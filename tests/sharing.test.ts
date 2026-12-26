/**
 * Sharing & Conflict Resolution test suite (Slice 8):
 * - Two physical peers converging after offline suggestions, stars, notes, and votes
 * - Idempotent / replayed votes counting once (per-device voting)
 * - Shortlist-only packets excluding raw profile and private notes
 * - 30 simulated participants, capacity handling (31st rejected)
 * - Denial of future updates after revocation / unpair
 * - Sample board protection
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { GiftIdea, PersonProfile } from '../src/contracts.ts';
import {
  BoardStore,
  CURRENT_SCHEMA_VERSION,
  ReplicationBaseAdapter,
  SAMPLE_BOARD_ID,
  type BoardRecord,
  type PortableBundle,
  type StorageAdapter,
  type StoredRecord,
} from '../src/storage/index.ts';
import {
  SharingError,
  SharingService,
  type DeviceIdentity,
  type TransportEnvelope,
  type TransportInviteOptions,
  type TransportInviteResult,
  type TransportJoinResult,
  type TransportPeer,
  type TransportPort,
  type TransportReceiveHandler,
} from '../src/sharing/index.ts';

// ---------------------------------------------------------------------------
// In-memory Tier 1 StorageAdapter for fast deterministic tests
// ---------------------------------------------------------------------------
class MemoryStorageAdapter<T = Record<string, unknown>> implements StorageAdapter<T> {
  readonly tier = 1 as const;
  private readonly records = new Map<string, StoredRecord<T>>();
  private readonly listeners = new Set<(records: StoredRecord<T>[]) => void>();

  async list(): Promise<StoredRecord<T>[]> {
    return Array.from(this.records.values()).map((r) => structuredClone(r));
  }

  async get(id: string): Promise<StoredRecord<T> | null> {
    const rec = this.records.get(id);
    return rec ? structuredClone(rec) : null;
  }

  async upsert(id: string, data: T): Promise<StoredRecord<T>> {
    const rec: StoredRecord<T> = {
      id,
      updatedAt: new Date().toISOString(),
      data: structuredClone(data),
    };
    this.records.set(id, rec);
    const snapshot = await this.list();
    for (const listener of this.listeners) listener(snapshot);
    return structuredClone(rec);
  }

  async remove(id: string): Promise<boolean> {
    const deleted = this.records.delete(id);
    if (deleted) {
      const snapshot = await this.list();
      for (const listener of this.listeners) listener(snapshot);
    }
    return deleted;
  }

  subscribe(listener: (records: StoredRecord<T>[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async exportBundle(): Promise<PortableBundle<T>> {
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      appId: 'thoughtful-gift-brainstormer',
      exportedAt: new Date().toISOString(),
      records: await this.list(),
    };
  }

  async importBundle(bundle: PortableBundle<T>, mode: 'merge' | 'replace' = 'merge'): Promise<number> {
    if (mode === 'replace') this.records.clear();
    for (const rec of bundle.records) {
      this.records.set(rec.id, structuredClone(rec));
    }
    return bundle.records.length;
  }
}

// ---------------------------------------------------------------------------
// Simulated P2P Transport Hub implementing TransportPort (B6 -> B8)
// ---------------------------------------------------------------------------
interface HubRoom {
  roomId: string;
  roomCode: string;
  qrPayload: string;
  boardId: string;
  scope: 'board' | 'shortlist';
  hostDeviceId: string;
  expiresAt: string;
  peers: Map<string, TransportPeer>;
}

class SimulatedTransportHub {
  private readonly rooms = new Map<string, HubRoom>();
  private readonly roomsByCode = new Map<string, HubRoom>();
  private readonly handlersByDevice = new Map<string, Set<TransportReceiveHandler>>();
  readonly sentPackets: Array<{ roomId: string; senderDeviceId: string; targetPeerId: string; payload: string }> = [];
  private codeSeq = 1000;

  createPort(deviceId: string): TransportPort {
    if (!this.handlersByDevice.has(deviceId)) {
      this.handlersByDevice.set(deviceId, new Set());
    }

    return {
      invite: async (options: TransportInviteOptions): Promise<TransportInviteResult> => {
        const roomCode = `GIFT-${this.codeSeq++}`;
        const qrPayload = `tgb://join?room=${options.roomId}&code=${roomCode}`;
        const expiresAt = new Date(Date.now() + (options.expiresInMs ?? 3600_000)).toISOString();
        const room: HubRoom = {
          roomId: options.roomId,
          roomCode,
          qrPayload,
          boardId: options.boardId,
          scope: options.scope,
          hostDeviceId: options.host.deviceId,
          expiresAt,
          peers: new Map([
            [
              options.host.deviceId,
              {
                deviceId: options.host.deviceId,
                displayName: options.host.displayName,
                status: 'paired',
                joinedAt: new Date().toISOString(),
              },
            ],
          ]),
        };
        this.rooms.set(room.roomId, room);
        this.roomsByCode.set(roomCode, room);
        return { roomId: room.roomId, roomCode, qrPayload, expiresAt };
      },

      join: async (inviteOrCode: string, device: DeviceIdentity): Promise<TransportJoinResult> => {
        let room = this.roomsByCode.get(inviteOrCode);
        if (!room && inviteOrCode.startsWith('tgb://join?')) {
          const url = new URL(inviteOrCode);
          const code = url.searchParams.get('code');
          if (code) room = this.roomsByCode.get(code);
        }
        if (!room) {
          throw new SharingError('INVALID_INVITE', `Invite "${inviteOrCode}" not found.`);
        }
        const existing = room.peers.get(device.deviceId);
        if (existing?.status === 'revoked') {
          return {
            roomId: room.roomId,
            boardId: room.boardId,
            scope: room.scope,
            hostDeviceId: room.hostDeviceId,
            status: 'rejected',
          };
        }
        room.peers.set(device.deviceId, {
          deviceId: device.deviceId,
          displayName: device.displayName,
          status: 'pending',
          joinedAt: new Date().toISOString(),
        });
        return {
          roomId: room.roomId,
          boardId: room.boardId,
          scope: room.scope,
          hostDeviceId: room.hostDeviceId,
          status: 'pending_approval',
        };
      },

      accept: async (roomId: string, peerDeviceId: string): Promise<TransportPeer> => {
        const room = this.rooms.get(roomId);
        if (!room) throw new SharingError('ROOM_NOT_FOUND', `Room "${roomId}" not found.`);
        const peer = room.peers.get(peerDeviceId);
        if (!peer) throw new SharingError('PEER_NOT_AUTHORIZED', `Peer "${peerDeviceId}" has not joined.`);
        const updated: TransportPeer = { ...peer, status: 'paired' };
        room.peers.set(peerDeviceId, updated);
        return updated;
      },

      send: async (roomId: string, targetPeerId: string | '*', payload: string): Promise<void> => {
        const room = this.rooms.get(roomId);
        if (!room) throw new SharingError('ROOM_NOT_FOUND', `Room "${roomId}" not found.`);
        this.sentPackets.push({ roomId, senderDeviceId: deviceId, targetPeerId, payload });

        const envelope: TransportEnvelope = {
          roomId,
          senderDeviceId: deviceId,
          receivedAt: new Date().toISOString(),
          payload,
        };

        if (targetPeerId === '*') {
          for (const [peerId, peer] of room.peers.entries()) {
            if (peerId === deviceId || peer.status !== 'paired') continue;
            await this.deliverToDevice(peerId, envelope);
          }
        } else {
          const target = room.peers.get(targetPeerId);
          if (target && target.status === 'paired') {
            await this.deliverToDevice(targetPeerId, envelope);
          }
        }
      },

      receive: (handler: TransportReceiveHandler): (() => void) => {
        const set = this.handlersByDevice.get(deviceId)!;
        set.add(handler);
        return () => {
          set.delete(handler);
        };
      },

      listPeers: async (roomId: string): Promise<TransportPeer[]> => {
        const room = this.rooms.get(roomId);
        return room ? Array.from(room.peers.values()) : [];
      },

      revoke: async (roomId: string, peerDeviceId: string): Promise<void> => {
        const room = this.rooms.get(roomId);
        if (!room) return;
        const peer = room.peers.get(peerDeviceId);
        if (peer) {
          room.peers.set(peerDeviceId, { ...peer, status: 'revoked' });
        }
      },

      close: async (): Promise<void> => {
        this.handlersByDevice.get(deviceId)?.clear();
      },
    };
  }

  async deliverToDevice(targetDeviceId: string, envelope: TransportEnvelope): Promise<void> {
    const handlers = this.handlersByDevice.get(targetDeviceId);
    if (!handlers) return;
    for (const handler of handlers) {
      await handler(envelope);
    }
  }
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------
function makeProfile(id = 'board-1'): PersonProfile {
  return {
    id,
    description: 'A hiker who just became a new dad and loves trail maps.',
    relationship: 'Brother',
    interests: ['hiking', 'maps', 'coffee'],
    traits: ['thoughtful', 'outdoorsy'],
    lifeEvents: ['new baby'],
    memory: 'Getting lost by the red bridge on Kinder Scout.',
    exclusions: ['novelty mugs'],
    occasion: 'New baby',
    maximumBudgetPence: 6000,
  };
}

function makeIdea(id: string, title: string): GiftIdea {
  return {
    id,
    conceptId: `concept-${id}`,
    title,
    family: 'practical',
    matchedCues: ['hiking', 'new baby'],
    reason: `Great fit: ${title}`,
    minimumPricePence: 2000,
    maximumPricePence: 4500,
    diyEligible: false,
    scoreExplanations: ['Matches hiking and new-baby occasion'],
  };
}

async function createPeerNode(
  hub: SimulatedTransportHub,
  device: DeviceIdentity,
  opts?: { maxParticipants?: number; now?: () => string },
): Promise<{
  store: BoardStore;
  replication: ReplicationBaseAdapter<BoardRecord>;
  sharing: SharingService;
}> {
  const base = new MemoryStorageAdapter<BoardRecord>();
  const replication = new ReplicationBaseAdapter<BoardRecord>({ base });
  const store = new BoardStore(replication);
  const sharing = new SharingService({
    storage: replication,
    transport: hub.createPort(device.deviceId),
    device,
    maxParticipants: opts?.maxParticipants,
    now: opts?.now,
  });
  return { store, replication, sharing };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('Tier 2 Sharing & Conflict Resolution (Slice 8)', () => {
  it('converges two physical peers after offline suggestions, stars, notes, and votes', async () => {
    const hub = new SimulatedTransportHub();
    let tick = 1000;
    const nextIso = (): string => new Date(1700000000000 + tick++ * 1000).toISOString();

    const host = await createPeerNode(hub, { deviceId: 'dev-host', displayName: 'Alice Phone' }, { now: nextIso });
    const guest = await createPeerNode(hub, { deviceId: 'dev-guest', displayName: 'Bob Laptop' }, { now: nextIso });

    const idea1 = makeIdea('idea-1', 'Trail-ready baby carrier');
    const idea2 = makeIdea('idea-2', 'Red bridge hand-drawn map');
    const idea3 = makeIdea('idea-3', 'Insulated flask for early walks');
    const idea4 = makeIdea('idea-4', 'Waterproof trail logbook');

    await host.store.saveDraft('board-hike', makeProfile('board-hike'), undefined, [idea1, idea2]);

    const invite = await host.sharing.inviteBoard('board-hike', 'board');
    const joinRes = await guest.sharing.joinRoom(invite.roomCode);
    assert.equal(joinRes.status, 'pending_approval');

    await host.sharing.acceptPeer(invite.roomId, { deviceId: 'dev-guest', displayName: 'Bob Laptop' });

    // Guest immediately sees initial board content.
    const guestInitial = await guest.store.getBoard('board-hike');
    assert.ok(guestInitial);
    assert.equal(guestInitial.profile.description, makeProfile('board-hike').description);
    assert.equal(guestInitial.ideas.length, 2);

    // Both peers go offline and make concurrent edits.
    host.sharing.setOnline(false);
    guest.sharing.setOnline(false);

    await host.sharing.addSuggestion('board-hike', idea3);
    await host.sharing.starIdea('board-hike', idea1, 'Check carrier weight limit');
    await host.sharing.setNote('board-hike', 'hostNote', 'Order before Friday');
    await host.sharing.castVote('board-hike', 'idea-1', 1);

    await guest.sharing.addSuggestion('board-hike', idea4);
    await guest.sharing.starIdea('board-hike', idea2, 'Frame in oak');
    await guest.sharing.setNote('board-hike', 'guestNote', 'I can split £25');
    await guest.sharing.castVote('board-hike', 'idea-1', 1);
    await guest.sharing.castVote('board-hike', 'idea-2', -1);

    assert.equal(host.sharing.getPendingChanges('board-hike').length, 4);
    assert.equal(guest.sharing.getPendingChanges('board-hike').length, 5);

    // Both peers come back online and sync.
    host.sharing.setOnline(true);
    guest.sharing.setOnline(true);

    const hostSync = await host.sharing.syncBoard('board-hike');
    const guestSync = await guest.sharing.syncBoard('board-hike');
    assert.equal(hostSync.flushed, 4);
    assert.equal(guestSync.flushed, 5);
    assert.equal(host.sharing.getPendingChanges('board-hike').length, 0);
    assert.equal(guest.sharing.getPendingChanges('board-hike').length, 0);

    const hostFinal = (await host.store.getBoard('board-hike'))!;
    const guestFinal = (await guest.store.getBoard('board-hike'))!;

    // Both peers converge to all 4 ideas, both starred items, both notes, and identical votes.
    assert.deepEqual(
      hostFinal.ideas.map((i) => i.id).sort(),
      ['idea-1', 'idea-2', 'idea-3', 'idea-4'],
    );
    assert.deepEqual(
      guestFinal.ideas.map((i) => i.id).sort(),
      ['idea-1', 'idea-2', 'idea-3', 'idea-4'],
    );
    assert.deepEqual(
      hostFinal.shortlist.map((s) => s.idea.id).sort(),
      ['idea-1', 'idea-2'],
    );
    assert.deepEqual(
      guestFinal.shortlist.map((s) => s.idea.id).sort(),
      ['idea-1', 'idea-2'],
    );
    assert.deepEqual(hostFinal.notes, {
      hostNote: 'Order before Friday',
      guestNote: 'I can split £25',
    });
    assert.deepEqual(guestFinal.notes, hostFinal.notes);

    const hostTally = await host.sharing.getVoteTally('board-hike', 'idea-1');
    const guestTally = await guest.sharing.getVoteTally('board-hike', 'idea-1');
    assert.equal(hostTally.upvotes, 2);
    assert.equal(hostTally.score, 2);
    assert.deepEqual(guestTally, hostTally);

    await host.sharing.close();
    await guest.sharing.close();
  });

  it('counts replayed votes once and updates per-device votes idempotently', async () => {
    const hub = new SimulatedTransportHub();
    const host = await createPeerNode(hub, { deviceId: 'dev-host', displayName: 'Host' });
    const guest = await createPeerNode(hub, { deviceId: 'dev-guest', displayName: 'Guest' });

    const idea1 = makeIdea('idea-1', 'Trail carrier');
    await host.store.saveDraft('board-votes', makeProfile('board-votes'), undefined, [idea1]);

    const invite = await host.sharing.inviteBoard('board-votes', 'board');
    await guest.sharing.joinRoom(invite.qrPayload);
    await host.sharing.acceptPeer(invite.roomId, { deviceId: 'dev-guest', displayName: 'Guest' });

    await guest.sharing.castVote('board-votes', 'idea-1', 1);
    await guest.sharing.syncBoard('board-votes');

    // Find the ops packet sent by dev-guest and replay it 5 times to dev-host.
    const guestOpsPacket = hub.sentPackets.find(
      (p) => p.senderDeviceId === 'dev-guest' && p.payload.includes('"cast_vote"'),
    );
    assert.ok(guestOpsPacket);

    for (let i = 0; i < 5; i++) {
      await hub.deliverToDevice('dev-host', {
        roomId: invite.roomId,
        senderDeviceId: 'dev-guest',
        receivedAt: new Date().toISOString(),
        payload: guestOpsPacket.payload,
      });
    }

    const tallyAfterReplay = await host.sharing.getVoteTally('board-votes', 'idea-1');
    assert.equal(tallyAfterReplay.upvotes, 1);
    assert.equal(tallyAfterReplay.downvotes, 0);
    assert.equal(tallyAfterReplay.score, 1);

    // Guest changes their vote from +1 to -1: replaces their per-device vote rather than adding.
    await guest.sharing.castVote('board-votes', 'idea-1', -1);
    await guest.sharing.syncBoard('board-votes');

    const tallyAfterChange = await host.sharing.getVoteTally('board-votes', 'idea-1');
    assert.equal(tallyAfterChange.upvotes, 0);
    assert.equal(tallyAfterChange.downvotes, 1);
    assert.equal(tallyAfterChange.score, -1);

    await host.sharing.close();
    await guest.sharing.close();
  });

  it('excludes raw profile and private notes from shortlist-only packets', async () => {
    const hub = new SimulatedTransportHub();
    const host = await createPeerNode(hub, { deviceId: 'dev-host', displayName: 'Host' });
    const guest = await createPeerNode(hub, { deviceId: 'dev-guest', displayName: 'Guest' });

    const idea1 = makeIdea('idea-short-1', 'Hand-drawn trail map');
    const idea2 = makeIdea('idea-unstarred', 'Unstarred idea');

    await host.store.saveDraft('board-shortlist', makeProfile('board-shortlist'), undefined, [idea1, idea2]);
    await host.store.setBoardNote('board-shortlist', 'privateSecret', 'Surprise party at 7pm');
    await host.store.starIdea('board-shortlist', idea1, 'Private wrap reminder');

    const invite = await host.sharing.inviteBoard('board-shortlist', 'shortlist');
    await guest.sharing.joinRoom(invite.roomCode);
    await host.sharing.acceptPeer(invite.roomId, { deviceId: 'dev-guest', displayName: 'Guest' });

    // Inspect every wire packet emitted: none may contain raw profile or private notes.
    for (const pkt of hub.sentPackets) {
      assert.equal(pkt.payload.includes('Surprise party at 7pm'), false);
      assert.equal(pkt.payload.includes('Private wrap reminder'), false);
      assert.equal(pkt.payload.includes('Getting lost by the red bridge'), false);
      assert.equal(pkt.payload.includes('novelty mugs'), false);
      assert.equal(pkt.payload.includes('idea-unstarred'), false);
    }

    const guestBoard = (await guest.store.getBoard('board-shortlist'))!;
    assert.equal(guestBoard.shortlist.length, 1);
    assert.equal(guestBoard.shortlist[0].idea.id, 'idea-short-1');
    assert.equal(guestBoard.shortlist[0].personalNote, '');
    assert.deepEqual(guestBoard.notes, {});
    assert.equal(guestBoard.profile.memory, '');
    assert.equal(guestBoard.profile.description, 'Shared shortlist');

    // Guest can still vote on the shortlisted item and both converge.
    await guest.sharing.castVote('board-shortlist', 'idea-short-1', 1);
    await guest.sharing.syncBoard('board-shortlist');

    const hostTally = await host.sharing.getVoteTally('board-shortlist', 'idea-short-1');
    assert.equal(hostTally.upvotes, 1);

    // Host's local private note in a shortlist-only room stays local and is not queued/sent.
    await host.sharing.setNote('board-shortlist', 'localOnly', 'Keep hidden');
    assert.equal(host.sharing.getPendingChanges('board-shortlist').length, 0);

    await host.sharing.close();
    await guest.sharing.close();
  });

  it('supports 30 simulated participants and rejects the 31st for capacity', async () => {
    const hub = new SimulatedTransportHub();
    const host = await createPeerNode(
      hub,
      { deviceId: 'dev-01', displayName: 'Participant 1 (Host)' },
      { maxParticipants: 30 },
    );

    const idea = makeIdea('idea-group', 'Group espresso machine');
    await host.store.saveDraft('board-30', makeProfile('board-30'), undefined, [idea]);
    await host.store.starIdea('board-30', idea);

    const invite = await host.sharing.inviteBoard('board-30', 'shortlist', { maxParticipants: 30 });

    const guests: Awaited<ReturnType<typeof createPeerNode>>[] = [];
    for (let i = 2; i <= 30; i++) {
      const dev: DeviceIdentity = {
        deviceId: `dev-${String(i).padStart(2, '0')}`,
        displayName: `Participant ${i}`,
      };
      const node = await createPeerNode(hub, dev, { maxParticipants: 30 });
      await node.sharing.joinRoom(invite.roomCode);
      await host.sharing.acceptPeer(invite.roomId, dev);
      guests.push(node);
    }

    assert.equal(host.sharing.listPairedDevices('board-30').length, 30);

    // 31st participant exceeds capacity.
    const extraDev: DeviceIdentity = { deviceId: 'dev-31', displayName: 'Participant 31' };
    const extraNode = await createPeerNode(hub, extraDev, { maxParticipants: 30 });
    await extraNode.sharing.joinRoom(invite.roomCode);

    await assert.rejects(
      () => host.sharing.acceptPeer(invite.roomId, extraDev),
      (err: unknown) => err instanceof SharingError && err.code === 'CAPACITY_EXCEEDED',
    );

    // All 30 participants vote and converge.
    await host.sharing.castVote('board-30', 'idea-group', 1);
    await host.sharing.syncBoard('board-30');
    for (const g of guests) {
      await g.sharing.castVote('board-30', 'idea-group', 1);
      await g.sharing.syncBoard('board-30');
    }

    const hostTally = await host.sharing.getVoteTally('board-30', 'idea-group');
    assert.equal(hostTally.upvotes, 30);
    assert.equal(hostTally.score, 30);

    await host.sharing.close();
    await extraNode.sharing.close();
    for (const g of guests) await g.sharing.close();
  });

  it('denies future updates after revocation / unpair', async () => {
    const hub = new SimulatedTransportHub();
    const host = await createPeerNode(hub, { deviceId: 'dev-host', displayName: 'Host' });
    const guest = await createPeerNode(hub, { deviceId: 'dev-guest', displayName: 'Guest' });

    const idea1 = makeIdea('idea-1', 'Trail carrier');
    await host.store.saveDraft('board-revoke', makeProfile('board-revoke'), undefined, [idea1]);

    const invite = await host.sharing.inviteBoard('board-revoke', 'board');
    await guest.sharing.joinRoom(invite.roomCode);
    await host.sharing.acceptPeer(invite.roomId, { deviceId: 'dev-guest', displayName: 'Guest' });

    const hostErrors: SharingError[] = [];
    host.sharing.onError((err) => hostErrors.push(err));

    // Unpair / revoke guest.
    await host.sharing.unpairDevice('board-revoke', 'dev-guest');

    const paired = host.sharing.listPairedDevices('board-revoke');
    const revokedPeer = paired.find((p) => p.deviceId === 'dev-guest');
    assert.equal(revokedPeer?.status, 'revoked');

    // Revoked guest attempts to send a spoofed/direct vote packet to host.
    const maliciousVotePacket = JSON.stringify({
      type: 'ops',
      version: 1,
      roomId: invite.roomId,
      boardId: 'board-revoke',
      scope: 'board',
      senderDeviceId: 'dev-guest',
      operations: [
        {
          opId: 'dev-guest:999',
          boardId: 'board-revoke',
          roomId: invite.roomId,
          scope: 'board',
          authorDeviceId: 'dev-guest',
          clock: { lamport: 999, timestamp: new Date().toISOString(), deviceId: 'dev-guest' },
          payload: { kind: 'cast_vote', ideaId: 'idea-1', value: -1 },
        },
      ],
    });

    await hub.deliverToDevice('dev-host', {
      roomId: invite.roomId,
      senderDeviceId: 'dev-guest',
      receivedAt: new Date().toISOString(),
      payload: maliciousVotePacket,
    });

    assert.equal(hostErrors.some((e) => e.code === 'PEER_REVOKED'), true);
    const tally = await host.sharing.getVoteTally('board-revoke', 'idea-1');
    assert.equal(tally.downvotes, 0);
    assert.equal(tally.score, 0);

    // Re-accepting a revoked peer without a new invite is also denied.
    await assert.rejects(
      () => host.sharing.acceptPeer(invite.roomId, { deviceId: 'dev-guest', displayName: 'Guest' }),
      (err: unknown) => err instanceof SharingError && err.code === 'PEER_REVOKED',
    );

    await host.sharing.close();
    await guest.sharing.close();
  });

  it('prevents sharing the sample board', async () => {
    const hub = new SimulatedTransportHub();
    const host = await createPeerNode(hub, { deviceId: 'dev-host', displayName: 'Host' });
    await host.store.getSampleBoard();

    await assert.rejects(
      () => host.sharing.inviteBoard(SAMPLE_BOARD_ID, 'board'),
      (err: unknown) => err instanceof SharingError && err.code === 'SAMPLE_BOARD_NOT_SHAREABLE',
    );

    await host.sharing.close();
  });
});
