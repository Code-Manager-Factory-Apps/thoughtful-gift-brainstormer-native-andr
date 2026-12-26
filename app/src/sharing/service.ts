/**
 * Tier 2 SharingService: orchestrates board & shortlist sharing over
 * ReplicationBaseAdapter (Tier 2 storage) and TransportPort (B6 -> B8).
 */
import type { GiftIdea, PersonProfile, Refinement } from '../contracts.ts';
import {
  ReplicationBaseAdapter,
  SAMPLE_BOARD_ID,
  type BoardRecord,
  type StorageAdapter,
  type VoteValue,
} from '../storage/index.ts';
import { SharingError } from './errors.ts';
import {
  buildScopedSnapshot,
  isOperationAllowedInScope,
  parsePacket,
  sanitizeOperationForScope,
  serializePacket,
} from './packets.ts';
import { applyOperationToBoard, applyScopedSnapshot, tallyVotes } from './reconcile.ts';
import type { TransportEnvelope, TransportPort } from './transport.ts';
import type {
  DeviceIdentity,
  JoinResult,
  LogicalClock,
  PairedDevice,
  PendingChange,
  RoomState,
  ShareInvite,
  ShareScope,
  SharedOperation,
  SharedOperationPayload,
  VoteTally,
} from './types.ts';

export const DEFAULT_MAX_PARTICIPANTS = 30;

export interface SharingServiceOptions {
  storage: ReplicationBaseAdapter<BoardRecord> | StorageAdapter<BoardRecord>;
  transport: TransportPort;
  device: DeviceIdentity;
  maxParticipants?: number;
  online?: boolean;
  now?: () => string;
}

export interface InviteOptions {
  expiresInMs?: number;
  maxParticipants?: number;
}

export interface SyncResult {
  flushed: number;
  online: boolean;
}

export type SharingErrorListener = (error: SharingError) => void;

export class SharingService {
  readonly replication: ReplicationBaseAdapter<BoardRecord>;
  readonly transport: TransportPort;
  readonly device: DeviceIdentity;
  private readonly defaultMaxParticipants: number;
  private readonly now: () => string;

  private online: boolean;
  private lamport = 0;
  private opSeq = 0;
  private readonly roomsById = new Map<string, RoomState>();
  private readonly roomIdByBoardId = new Map<string, string>();
  private readonly pendingByBoardId = new Map<string, PendingChange[]>();
  private readonly errorListeners = new Set<SharingErrorListener>();
  private readonly unsubscribeTransport: () => void;

  constructor(options: SharingServiceOptions) {
    this.replication =
      options.storage instanceof ReplicationBaseAdapter
        ? options.storage
        : new ReplicationBaseAdapter<BoardRecord>({ base: options.storage });
    this.transport = options.transport;
    this.device = options.device;
    this.defaultMaxParticipants = options.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
    this.online = options.online ?? true;
    this.now = options.now ?? (() => new Date().toISOString());

    this.unsubscribeTransport = this.transport.receive((envelope) =>
      this.handleEnvelope(envelope),
    );
  }

  isOnline(): boolean {
    return this.online;
  }

  setOnline(online: boolean): void {
    this.online = online;
  }

  onError(listener: SharingErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  private emitError(err: SharingError): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }

  private nextClock(): LogicalClock {
    this.lamport += 1;
    return {
      lamport: this.lamport,
      timestamp: this.now(),
      deviceId: this.device.deviceId,
    };
  }

  private nextOpId(): string {
    this.opSeq += 1;
    return `${this.device.deviceId}:${this.opSeq}`;
  }

  getRoomForBoard(boardId: string): RoomState | undefined {
    const roomId = this.roomIdByBoardId.get(boardId);
    return roomId ? this.roomsById.get(roomId) : undefined;
  }

  async inviteBoard(
    boardId: string,
    scope: ShareScope,
    options: InviteOptions = {},
  ): Promise<ShareInvite> {
    if (boardId === SAMPLE_BOARD_ID) {
      throw new SharingError(
        'SAMPLE_BOARD_NOT_SHAREABLE',
        'The sample board stays local and cannot be shared.',
      );
    }

    const existing = await this.replication.get(boardId);
    if (!existing) {
      throw new SharingError('BOARD_NOT_FOUND', `Board "${boardId}" does not exist.`);
    }

    this.replication.optInBoard(boardId);

    const roomId = `room-${boardId}-${Date.now().toString(36)}`;
    const maxParticipants = options.maxParticipants ?? this.defaultMaxParticipants;
    const inviteRes = await this.transport.invite({
      roomId,
      boardId,
      scope,
      host: this.device,
      expiresInMs: options.expiresInMs,
      maxParticipants,
    });

    const timestamp = this.now();
    const hostPeer: PairedDevice = {
      deviceId: this.device.deviceId,
      displayName: this.device.displayName,
      roomId: inviteRes.roomId,
      boardId,
      scope,
      role: 'host',
      status: 'paired',
      pairedAt: timestamp,
      lastSeenAt: timestamp,
    };

    const room: RoomState = {
      roomId: inviteRes.roomId,
      boardId,
      scope,
      role: 'host',
      hostDeviceId: this.device.deviceId,
      roomCode: inviteRes.roomCode,
      qrPayload: inviteRes.qrPayload,
      maxParticipants,
      peers: { [this.device.deviceId]: hostPeer },
      revokedDevices: {},
      seenOpIds: [],
      starTombstones: {},
      starClocks: {},
      noteClocks: {},
      voteClocks: {},
    };

    this.roomsById.set(room.roomId, room);
    this.roomIdByBoardId.set(boardId, room.roomId);

    const updatedBoard: BoardRecord = {
      ...structuredClone(existing.data),
      replication: {
        optedIn: true,
        roomId: room.roomId,
        lastSyncedAt: existing.data.replication.lastSyncedAt,
      },
    };
    await this.replication.upsert(boardId, updatedBoard);

    return {
      roomId: inviteRes.roomId,
      roomCode: inviteRes.roomCode,
      qrPayload: inviteRes.qrPayload,
      boardId,
      scope,
      hostDeviceId: this.device.deviceId,
      createdAt: timestamp,
      expiresAt: inviteRes.expiresAt,
    };
  }

  async joinRoom(inviteOrCode: string): Promise<JoinResult> {
    const res = await this.transport.join(inviteOrCode, this.device);
    if (res.status === 'rejected') {
      return {
        roomId: res.roomId,
        boardId: res.boardId,
        scope: res.scope,
        status: 'rejected',
        hostDeviceId: res.hostDeviceId,
      };
    }

    this.replication.optInBoard(res.boardId);
    const timestamp = this.now();
    const peerStatus = res.status === 'paired' ? 'paired' : 'pending';

    const room: RoomState = {
      roomId: res.roomId,
      boardId: res.boardId,
      scope: res.scope,
      role: 'guest',
      hostDeviceId: res.hostDeviceId,
      maxParticipants: this.defaultMaxParticipants,
      peers: {
        [res.hostDeviceId]: {
          deviceId: res.hostDeviceId,
          displayName: 'Host',
          roomId: res.roomId,
          boardId: res.boardId,
          scope: res.scope,
          role: 'host',
          status: 'paired',
          pairedAt: timestamp,
        },
        [this.device.deviceId]: {
          deviceId: this.device.deviceId,
          displayName: this.device.displayName,
          roomId: res.roomId,
          boardId: res.boardId,
          scope: res.scope,
          role: 'guest',
          status: peerStatus,
          pairedAt: timestamp,
        },
      },
      revokedDevices: {},
      seenOpIds: [],
      starTombstones: {},
      starClocks: {},
      noteClocks: {},
      voteClocks: {},
    };

    this.roomsById.set(room.roomId, room);
    this.roomIdByBoardId.set(res.boardId, room.roomId);

    return {
      roomId: res.roomId,
      boardId: res.boardId,
      scope: res.scope,
      status: res.status,
      hostDeviceId: res.hostDeviceId,
    };
  }

  async acceptPeer(roomId: string, peer: DeviceIdentity): Promise<PairedDevice> {
    const room = this.roomsById.get(roomId);
    if (!room) {
      throw new SharingError('ROOM_NOT_FOUND', `Room "${roomId}" was not found.`);
    }

    if (room.revokedDevices[peer.deviceId]) {
      throw new SharingError(
        'PEER_REVOKED',
        `Device "${peer.deviceId}" was revoked and cannot be re-accepted without a new invite.`,
      );
    }

    const activePeerCount = Object.values(room.peers).filter(
      (p) => p.status === 'paired',
    ).length;
    const alreadyPaired = room.peers[peer.deviceId]?.status === 'paired';
    if (!alreadyPaired && activePeerCount >= room.maxParticipants) {
      throw new SharingError(
        'CAPACITY_EXCEEDED',
        `Room "${roomId}" has reached its maximum capacity of ${room.maxParticipants} participants.`,
      );
    }

    await this.transport.accept(roomId, peer.deviceId);

    const timestamp = this.now();
    const paired: PairedDevice = {
      deviceId: peer.deviceId,
      displayName: peer.displayName,
      roomId,
      boardId: room.boardId,
      scope: room.scope,
      role: 'guest',
      status: 'paired',
      pairedAt: timestamp,
      lastSeenAt: timestamp,
    };
    room.peers[peer.deviceId] = paired;

    // Send initial scoped snapshot and current roster to the newly accepted peer,
    // and broadcast updated roster to existing peers.
    const boardRec = await this.replication.get(room.boardId);
    if (this.online) {
      if (boardRec) {
        const snapshot = buildScopedSnapshot(boardRec.data, roomId, room.scope);
        const packet = serializePacket({
          type: 'snapshot',
          version: 1,
          roomId,
          boardId: room.boardId,
          scope: room.scope,
          senderDeviceId: this.device.deviceId,
          snapshot,
        });
        await this.transport.send(roomId, peer.deviceId, packet);
      }

      const rosterPacket = serializePacket({
        type: 'roster',
        version: 1,
        roomId,
        boardId: room.boardId,
        senderDeviceId: this.device.deviceId,
        peers: Object.values(room.peers),
      });
      await this.transport.send(roomId, '*', rosterPacket);
    }

    return paired;
  }

  listPairedDevices(boardId?: string): PairedDevice[] {
    const result: PairedDevice[] = [];
    for (const room of this.roomsById.values()) {
      if (boardId && room.boardId !== boardId) continue;
      for (const peer of Object.values(room.peers)) {
        result.push(structuredClone(peer));
      }
    }
    return result;
  }

  async unpairDevice(boardId: string, peerDeviceId: string): Promise<void> {
    const room = this.getRoomForBoard(boardId);
    if (!room) {
      throw new SharingError('ROOM_NOT_FOUND', `No shared room for board "${boardId}".`);
    }

    const revokedAt = this.now();
    room.revokedDevices[peerDeviceId] = revokedAt;
    if (room.peers[peerDeviceId]) {
      room.peers[peerDeviceId] = {
        ...room.peers[peerDeviceId],
        status: 'revoked',
        revokedAt,
      };
    }

    await this.transport.revoke(room.roomId, peerDeviceId);

    if (this.online) {
      const packet = serializePacket({
        type: 'revoke',
        version: 1,
        roomId: room.roomId,
        boardId,
        senderDeviceId: this.device.deviceId,
        revokedDeviceId: peerDeviceId,
        revokedAt,
      });
      await this.transport.send(room.roomId, '*', packet);
    }

    if (peerDeviceId === this.device.deviceId) {
      this.pendingByBoardId.delete(boardId);
      this.replication.optOutBoard(boardId);
    }
  }

  getPendingChanges(boardId?: string): PendingChange[] {
    if (boardId) {
      return structuredClone(this.pendingByBoardId.get(boardId) ?? []);
    }
    const all: PendingChange[] = [];
    for (const list of this.pendingByBoardId.values()) {
      all.push(...structuredClone(list));
    }
    return all;
  }

  private async recordLocalOperation(
    boardId: string,
    payload: SharedOperationPayload,
  ): Promise<BoardRecord> {
    const rec = await this.replication.get(boardId);
    if (!rec) {
      throw new SharingError('BOARD_NOT_FOUND', `Board "${boardId}" does not exist.`);
    }

    const room = this.getRoomForBoard(boardId);
    if (!room) {
      throw new SharingError('ROOM_NOT_FOUND', `Board "${boardId}" is not shared.`);
    }

    if (room.revokedDevices[this.device.deviceId]) {
      throw new SharingError(
        'PEER_REVOKED',
        `This device has been revoked from board "${boardId}".`,
      );
    }

    const op: SharedOperation = {
      opId: this.nextOpId(),
      boardId,
      roomId: room.roomId,
      scope: room.scope,
      authorDeviceId: this.device.deviceId,
      clock: this.nextClock(),
      payload,
    };

    // Apply locally; for shortlist-only boards, private notes/profile stay local only.
    let updatedBoard = structuredClone(rec.data);
    if (isOperationAllowedInScope(op, room.scope)) {
      const res = applyOperationToBoard(updatedBoard, room, op);
      updatedBoard = res.board;
      const sanitized = sanitizeOperationForScope(op, room.scope);
      if (sanitized) {
        const queue = this.pendingByBoardId.get(boardId) ?? [];
        queue.push({
          op: sanitized,
          queuedAt: this.now(),
          attempts: 0,
        });
        this.pendingByBoardId.set(boardId, queue);
      }
    } else if (payload.kind === 'set_note') {
      updatedBoard.notes[payload.key] = payload.value;
      updatedBoard.updatedAt = op.clock.timestamp;
    } else if (payload.kind === 'update_profile') {
      updatedBoard.profile = structuredClone(payload.profile);
      updatedBoard.updatedAt = op.clock.timestamp;
    } else if (payload.kind === 'update_refinement') {
      updatedBoard.refinement = structuredClone(payload.refinement);
      updatedBoard.updatedAt = op.clock.timestamp;
    }

    const saved = await this.replication.upsert(boardId, updatedBoard);
    return saved.data;
  }

  async addSuggestion(boardId: string, idea: GiftIdea): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, { kind: 'add_idea', idea });
  }

  async starIdea(
    boardId: string,
    idea: GiftIdea,
    personalNote?: string,
  ): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, {
      kind: 'star_idea',
      idea,
      savedAt: this.now(),
      personalNote,
    });
  }

  async unstarIdea(boardId: string, ideaId: string): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, {
      kind: 'unstar_idea',
      ideaId,
      unstarredAt: this.now(),
    });
  }

  async setNote(boardId: string, key: string, value: string): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, { kind: 'set_note', key, value });
  }

  async castVote(
    boardId: string,
    ideaId: string,
    value: VoteValue,
  ): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, { kind: 'cast_vote', ideaId, value });
  }

  async updateProfile(boardId: string, profile: PersonProfile): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, { kind: 'update_profile', profile });
  }

  async updateRefinement(
    boardId: string,
    refinement: Refinement,
  ): Promise<BoardRecord> {
    return this.recordLocalOperation(boardId, {
      kind: 'update_refinement',
      refinement,
    });
  }

  async syncBoard(boardId: string): Promise<SyncResult> {
    if (!this.online) {
      return { flushed: 0, online: false };
    }

    const room = this.getRoomForBoard(boardId);
    if (!room) {
      throw new SharingError('ROOM_NOT_FOUND', `No shared room for board "${boardId}".`);
    }

    if (room.revokedDevices[this.device.deviceId]) {
      throw new SharingError(
        'PEER_REVOKED',
        `This device has been revoked from board "${boardId}".`,
      );
    }

    const queue = this.pendingByBoardId.get(boardId) ?? [];
    if (queue.length === 0) {
      return { flushed: 0, online: true };
    }

    const operations = queue.map((item) => item.op);
    const packet = serializePacket({
      type: 'ops',
      version: 1,
      roomId: room.roomId,
      boardId,
      scope: room.scope,
      senderDeviceId: this.device.deviceId,
      operations,
    });

    await this.transport.send(room.roomId, '*', packet);
    this.pendingByBoardId.set(boardId, []);
    return { flushed: operations.length, online: true };
  }

  async getVoteTally(boardId: string, ideaId: string): Promise<VoteTally> {
    const rec = await this.replication.get(boardId);
    if (!rec) {
      throw new SharingError('BOARD_NOT_FOUND', `Board "${boardId}" does not exist.`);
    }
    return tallyVotes(rec.data, ideaId);
  }

  async handleEnvelope(envelope: TransportEnvelope): Promise<void> {
    const room = this.roomsById.get(envelope.roomId);
    if (!room) return;

    let packet;
    try {
      packet = parsePacket(envelope.payload);
    } catch (err) {
      if (err instanceof SharingError) this.emitError(err);
      return;
    }

    if (packet.senderDeviceId !== envelope.senderDeviceId) {
      this.emitError(
        new SharingError(
          'IDENTITY_MISMATCH',
          `Packet sender "${packet.senderDeviceId}" does not match authenticated transport sender "${envelope.senderDeviceId}".`,
        ),
      );
      return;
    }

    if (room.revokedDevices[envelope.senderDeviceId]) {
      this.emitError(
        new SharingError(
          'PEER_REVOKED',
          `Denied update from revoked device "${envelope.senderDeviceId}".`,
        ),
      );
      return;
    }

    if (envelope.senderDeviceId !== room.hostDeviceId) {
      const peer = room.peers[envelope.senderDeviceId];
      if (!peer || peer.status !== 'paired') {
        this.emitError(
          new SharingError(
            'PEER_NOT_AUTHORIZED',
            `Device "${envelope.senderDeviceId}" is not an authorized peer in room "${room.roomId}".`,
          ),
        );
        return;
      }
      peer.lastSeenAt = envelope.receivedAt;
    }

    if (packet.type === 'revoke') {
      if (
        envelope.senderDeviceId !== room.hostDeviceId &&
        envelope.senderDeviceId !== packet.revokedDeviceId
      ) {
        this.emitError(
          new SharingError(
            'PEER_NOT_AUTHORIZED',
            'Only the host or the device itself can issue a revocation.',
          ),
        );
        return;
      }
      room.revokedDevices[packet.revokedDeviceId] = packet.revokedAt;
      if (room.peers[packet.revokedDeviceId]) {
        room.peers[packet.revokedDeviceId] = {
          ...room.peers[packet.revokedDeviceId],
          status: 'revoked',
          revokedAt: packet.revokedAt,
        };
      }
      if (packet.revokedDeviceId === this.device.deviceId) {
        this.pendingByBoardId.delete(room.boardId);
        this.replication.optOutBoard(room.boardId);
      }
      return;
    }

    if (packet.type === 'roster') {
      if (envelope.senderDeviceId !== room.hostDeviceId) {
        this.emitError(
          new SharingError('PEER_NOT_AUTHORIZED', 'Only the host can publish the peer roster.'),
        );
        return;
      }
      for (const peer of packet.peers) {
        if (room.revokedDevices[peer.deviceId]) continue;
        room.peers[peer.deviceId] = structuredClone(peer);
      }
      return;
    }

    if (packet.type === 'snapshot') {
      if (room.scope === 'shortlist' && packet.snapshot.scope !== 'shortlist') {
        this.emitError(
          new SharingError(
            'SCOPE_VIOLATION',
            'Received full-board snapshot in a shortlist-only room.',
          ),
        );
        return;
      }
      const existing = await this.replication.get(room.boardId);
      const merged = applyScopedSnapshot(
        existing ? existing.data : null,
        room,
        packet.snapshot,
      );
      await this.replication.upsert(room.boardId, merged);
      return;
    }

    if (packet.type === 'ops') {
      const existing = await this.replication.get(room.boardId);
      if (!existing) return;

      let currentBoard = structuredClone(existing.data);
      let changed = false;

      for (const op of packet.operations) {
        if (op.authorDeviceId !== envelope.senderDeviceId) {
          this.emitError(
            new SharingError(
              'IDENTITY_MISMATCH',
              `Operation author "${op.authorDeviceId}" does not match sender "${envelope.senderDeviceId}".`,
            ),
          );
          continue;
        }

        try {
          const res = applyOperationToBoard(currentBoard, room, op);
          if (res.applied) {
            currentBoard = res.board;
            changed = true;
          }
        } catch (err) {
          if (err instanceof SharingError) {
            this.emitError(err);
          }
        }
      }

      if (changed) {
        await this.replication.upsert(room.boardId, currentBoard);
      }
    }
  }

  async close(): Promise<void> {
    this.unsubscribeTransport();
    await this.transport.close();
  }
}
