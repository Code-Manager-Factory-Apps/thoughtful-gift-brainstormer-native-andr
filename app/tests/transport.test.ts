import test from 'node:test';
import assert from 'node:assert/strict';
import type { NativeGateway } from '../src/contracts.ts';
import {
  ReplayGuard,
  TransportError,
  createTransportPort,
  type RtcDataChannelLike,
  type RtcFactory,
  type RtcPeerConnectionLike,
  type RtcSessionDescriptionLike,
  type TransportFrame,
} from '../src/transport/index.ts';
import { decryptFrame, encryptFrame, generateEcdhKeyPair, deriveSessionKeys, deriveSharedSecret } from '../src/transport/crypto.ts';

/**
 * In-memory WebRTC pair that enforces iceServers: [] (no STUN/TURN)
 * and models real offer/answer SDP + DataChannel delivery.
 */
function createInMemoryRtcEnvironment(): {
  rtcFactory: RtcFactory;
  iceConfigs: Array<{ iceServers: [] }>;
} {
  const iceConfigs: Array<{ iceServers: [] }> = [];
  const offerRegistry = new Map<string, MemoryPeerConnection>();

  class MemoryDataChannel implements RtcDataChannelLike {
    readonly label: string;
    readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    peerChannel: MemoryDataChannel | null = null;

    constructor(label: string) {
      this.label = label;
    }

    send(data: string): void {
      if (this.readyState !== 'open' || !this.peerChannel || this.peerChannel.readyState !== 'open') {
        throw new Error('DataChannel is not open');
      }
      const target = this.peerChannel;
      queueMicrotask(() => {
        target.onmessage?.({ data });
      });
    }

    close(): void {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      this.onclose?.();
      if (this.peerChannel && this.peerChannel.readyState !== 'closed') {
        const peer = this.peerChannel;
        peer.readyState = 'closed';
        peer.onclose?.();
      }
    }
  }

  class MemoryPeerConnection implements RtcPeerConnectionLike {
    iceGatheringState: 'new' | 'gathering' | 'complete' = 'new';
    localDescription: RtcSessionDescriptionLike | null = null;
    onicegatheringstatechange: (() => void) | null = null;
    ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    private localChannel: MemoryDataChannel | null = null;
    private remotePc: MemoryPeerConnection | null = null;
    private readonly id = `pc-${Math.random().toString(36).slice(2, 10)}`;

    createDataChannel(label: string): RtcDataChannelLike {
      const ch = new MemoryDataChannel(label);
      this.localChannel = ch;
      return ch;
    }

    async createOffer(): Promise<RtcSessionDescriptionLike> {
      return { type: 'offer', sdp: `v=0\r\no=- 1 1 IN IP4 192.168.1.10\r\na=pc:${this.id}` };
    }

    async createAnswer(): Promise<RtcSessionDescriptionLike> {
      return { type: 'answer', sdp: `v=0\r\no=- 2 1 IN IP4 192.168.1.20\r\na=pc:${this.id}` };
    }

    async setLocalDescription(desc: RtcSessionDescriptionLike): Promise<void> {
      this.localDescription = desc;
      if (desc.type === 'offer') {
        offerRegistry.set(this.id, this);
      }
      this.iceGatheringState = 'complete';
      this.onicegatheringstatechange?.();
    }

    async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
      const match = /a=pc:([^\s]+)/.exec(desc.sdp);
      if (!match) throw new Error('Invalid SDP');
      const other = offerRegistry.get(match[1]);
      if (desc.type === 'offer' && other) {
        this.remotePc = other;
        other.remotePc = this;
        offerRegistry.set(this.id, this);
      } else if (desc.type === 'answer' && other) {
        this.remotePc = other;
        other.remotePc = this;
        // Connect data channels on answer completion
        const hostCh = this.localChannel;
        if (hostCh) {
          const peerCh = new MemoryDataChannel(hostCh.label);
          hostCh.peerChannel = peerCh;
          peerCh.peerChannel = hostCh;
          peerCh.readyState = 'open';
          hostCh.readyState = 'open';
          queueMicrotask(() => {
            other.ondatachannel?.({ channel: peerCh });
            hostCh.onopen?.();
            peerCh.onopen?.();
          });
        }
      }
    }

    close(): void {
      this.localChannel?.close();
      this.remotePc = null;
    }
  }

  const rtcFactory: RtcFactory = (config) => {
    iceConfigs.push(config);
    return new MemoryPeerConnection();
  };

  return { rtcFactory, iceConfigs };
}

const unavailableNativeGateway: NativeGateway = {
  available: false,
  async invoke() {
    throw new Error('Native unavailable');
  },
};

test('browser startup without Tauri works for WebRTC and rejects native-lan cleanly', async () => {
  const { rtcFactory } = createInMemoryRtcEnvironment();
  const port = createTransportPort({
    nativeGateway: unavailableNativeGateway,
    rtcFactory,
  });

  const identity = await port.getIdentity();
  assert.ok(identity.deviceId.startsWith('web-'));
  assert.match(identity.fingerprint, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

  await assert.rejects(
    () => port.invite({ mode: 'native-lan', boardId: 'board-1' }),
    (err: unknown) => err instanceof TransportError && err.code === 'NATIVE_UNAVAILABLE',
  );
  await port.close();
});

test('web-to-web offline WebRTC pairing, SAS match, and bidirectional encrypted frames (no STUN/TURN)', async () => {
  const { rtcFactory, iceConfigs } = createInMemoryRtcEnvironment();
  const host = createTransportPort({
    nativeGateway: unavailableNativeGateway,
    rtcFactory,
    deviceLabel: 'Host Browser',
  });
  const guest = createTransportPort({
    nativeGateway: unavailableNativeGateway,
    rtcFactory,
    deviceLabel: 'Guest Browser',
  });

  const hostReceived: TransportFrame[] = [];
  const guestReceived: TransportFrame[] = [];
  host.receive((ev) => hostReceived.push(ev.frame));
  guest.receive((ev) => guestReceived.push(ev.frame));

  const invite = await host.invite({ mode: 'webrtc-offline', boardId: 'board-hiking', ttlMs: 60_000 });
  assert.ok(invite.offerPayload);
  assert.ok(invite.qrPayload.startsWith('tgb://webrtc-offer/'));
  assert.equal(invite.singleUse, true);

  const joinSession = await guest.join({
    mode: 'webrtc-offline',
    qrPayload: invite.qrPayload,
    peerLabel: 'Guest Browser',
  });
  assert.equal(joinSession.status, 'awaiting_answer');
  assert.ok(joinSession.answerPayload);

  const pendingReq = await host.completeAnswer(invite.inviteId, joinSession.answerPayload!);
  assert.equal(pendingReq.fingerprint, joinSession.fingerprint, 'SAS fingerprint must match on both peers');

  const session = await host.accept(pendingReq.requestId);
  assert.equal(session.mode, 'webrtc-offline');

  // Allow microtasks for DataChannel open
  await new Promise((r) => setTimeout(r, 20));

  // Verify zero STUN/TURN servers configured
  assert.ok(iceConfigs.length >= 2);
  for (const cfg of iceConfigs) {
    assert.deepEqual(cfg.iceServers, []);
  }

  // Bidirectional frames (text + binary)
  await host.send(session.peerId, { type: 'board:sync', payload: JSON.stringify({ title: 'Trail carrier' }) });
  await guest.send(joinSession.peerId!, { type: 'vote:cast', payload: new Uint8Array([1, 2, 3, 4]) });

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(guestReceived.length, 1);
  assert.equal(guestReceived[0].type, 'board:sync');
  assert.equal(guestReceived[0].payload, JSON.stringify({ title: 'Trail carrier' }));

  assert.equal(hostReceived.length, 1);
  assert.equal(hostReceived[0].type, 'vote:cast');
  assert.deepEqual(hostReceived[0].payload, new Uint8Array([1, 2, 3, 4]));

  await host.close();
  await guest.close();
});

test('web-to-native offline WebRTC exchange works without hosted signaling', async () => {
  const { rtcFactory } = createInMemoryRtcEnvironment();
  const nativeHostGateway: NativeGateway = {
    available: true,
    async invoke<T>(command: string): Promise<T> {
      if (command === 'peer_get_identity') {
        return {
          deviceId: 'native-host-1',
          label: 'Desktop Tauri',
          publicKeyB64: 'native-pub',
          fingerprint: 'AAAA-BBBB-CCCC-DDDD',
        } as T;
      }
      if (command === 'peer_poll_events') return [] as T;
      if (command === 'peer_list_trusted') return [] as T;
      return undefined as T;
    },
  };

  const nativePeer = createTransportPort({ nativeGateway: nativeHostGateway, rtcFactory, pollIntervalMs: 5000 });
  const webPeer = createTransportPort({ nativeGateway: unavailableNativeGateway, rtcFactory });

  const webMsgs: TransportFrame[] = [];
  webPeer.receive((ev) => webMsgs.push(ev.frame));

  const invite = await nativePeer.invite({ mode: 'webrtc-offline', boardId: 'board-1' });
  const joined = await webPeer.join({ mode: 'webrtc-offline', offerPayload: invite.offerPayload });
  const pending = await nativePeer.completeAnswer(invite.inviteId, joined.answerPayload!);
  const session = await nativePeer.accept(pending.requestId);

  await new Promise((r) => setTimeout(r, 20));
  await nativePeer.send(session.peerId, { type: 'shortlist:add', payload: 'Hand-drawn bridge map' });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(webMsgs.length, 1);
  assert.equal(webMsgs[0].payload, 'Hand-drawn bridge map');

  await nativePeer.close();
  await webPeer.close();
});

test('invite expiry, single-use consumption, and unpair/revocation enforcement', async () => {
  const { rtcFactory } = createInMemoryRtcEnvironment();
  let clock = 1_000_000;
  const host = createTransportPort({
    nativeGateway: unavailableNativeGateway,
    rtcFactory,
    now: () => clock,
  });
  const guest = createTransportPort({
    nativeGateway: unavailableNativeGateway,
    rtcFactory,
    now: () => clock,
  });

  // 1. Expired offer is rejected
  const expiredInvite = await host.invite({ mode: 'webrtc-offline', boardId: 'b1', ttlMs: 1000 });
  clock += 2000;
  await assert.rejects(
    () => guest.join({ mode: 'webrtc-offline', offerPayload: expiredInvite.offerPayload }),
    (err: unknown) => err instanceof TransportError && err.code === 'INVITE_EXPIRED',
  );

  // 2. Single-use invite rejects second answer
  const invite = await host.invite({ mode: 'webrtc-offline', boardId: 'b1', ttlMs: 60_000 });
  const join1 = await guest.join({ mode: 'webrtc-offline', offerPayload: invite.offerPayload });
  const req1 = await host.completeAnswer(invite.inviteId, join1.answerPayload!);
  const session = await host.accept(req1.requestId);

  await assert.rejects(
    () => host.completeAnswer(invite.inviteId, join1.answerPayload!),
    (err: unknown) => err instanceof TransportError && err.code === 'INVITE_CONSUMED',
  );

  await new Promise((r) => setTimeout(r, 20));

  // 3. Revocation closes channel and blocks send, reconnect, and future joins
  await host.revoke(session.peerId);
  const peers = await host.listPeers();
  assert.equal(peers.find((p) => p.peerId === session.peerId)?.status, 'revoked');

  await assert.rejects(
    () => host.send(session.peerId, { type: 'ping', payload: 'after-revoke' }),
    (err: unknown) => err instanceof TransportError && err.code === 'PEER_REVOKED',
  );
  await assert.rejects(
    () => host.reconnect(session.peerId),
    (err: unknown) => err instanceof TransportError && err.code === 'PEER_REVOKED',
  );

  const invite2 = await host.invite({ mode: 'webrtc-offline', boardId: 'b1', ttlMs: 60_000 });
  const join2 = await guest.join({ mode: 'webrtc-offline', offerPayload: invite2.offerPayload });
  await assert.rejects(
    () => host.completeAnswer(invite2.inviteId, join2.answerPayload!),
    (err: unknown) => err instanceof TransportError && err.code === 'PEER_REVOKED',
  );

  await host.close();
  await guest.close();
});

test('replay protection and AES-GCM frame authentication reject duplicates and tampering', async () => {
  const guard = new ReplayGuard(64);
  guard.checkAndMark(1);
  guard.checkAndMark(2);
  assert.throws(
    () => guard.checkAndMark(2),
    (err: unknown) => err instanceof TransportError && err.code === 'REPLAY_DETECTED',
  );
  guard.checkAndMark(100);
  assert.throws(
    () => guard.checkAndMark(10),
    (err: unknown) => err instanceof TransportError && err.code === 'REPLAY_DETECTED',
  );

  const kpA = await generateEcdhKeyPair(false);
  const kpB = await generateEcdhKeyPair(false);
  const sharedA = await deriveSharedSecret(kpA.privateKey, kpB.publicKeyB64);
  const sharedB = await deriveSharedSecret(kpB.privateKey, kpA.publicKeyB64);
  const keysHost = await deriveSessionKeys(sharedA, 'room-x', 'host');
  const keysPeer = await deriveSessionKeys(sharedB, 'room-x', 'peer');

  const env = await encryptFrame(keysHost.txKey, keysHost.txDir, 1, { type: 'note', payload: 'hello' });
  const dec = await decryptFrame(keysPeer.rxKey, keysPeer.rxDir, env);
  assert.equal(dec.payload, 'hello');

  // Tamper ciphertext
  const tampered = { ...env, ct: env.ct.slice(0, -2) + (env.ct.endsWith('AA') ? 'BB' : 'AA') };
  await assert.rejects(
    () => decryptFrame(keysPeer.rxKey, keysPeer.rxDir, tampered),
    (err: unknown) => err instanceof TransportError && err.code === 'INVALID_PAYLOAD',
  );
});

test('native LAN pairing by QR and typed short code, failed code rate-limiting, reconnect, and bidirectional frames', async () => {
  // Simulate a stateful native LAN bus connecting two NativeGateway instances
  const rooms = new Map<
    string,
    {
      inviteId: string;
      shortCode: string;
      endpoint: string;
      fingerprint: string;
      failedAttempts: number;
      consumed: boolean;
      hostDeviceId: string;
    }
  >();
  const hostEvents: Array<Record<string, unknown>> = [];
  const guestEvents: Array<Record<string, unknown>> = [];
  const pendingReqs = new Map<string, { peerId: string; peerLabel: string; roomId: string }>();
  const trusted = new Set<string>();
  const revoked = new Set<string>();

  const hostGateway: NativeGateway = {
    available: true,
    async invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
      if (command === 'peer_get_identity') {
        return { deviceId: 'native-host', label: 'Host', publicKeyB64: 'hpub', fingerprint: '1111-2222-3333-4444' } as T;
      }
      if (command === 'peer_create_invite') {
        const roomId = `room-${rooms.size + 1}`;
        const shortCode = 'K7M9P2';
        const endpoint = '192.168.1.42:45124';
        rooms.set(roomId, {
          inviteId: `inv-${rooms.size + 1}`,
          shortCode,
          endpoint,
          fingerprint: '1111-2222-3333-4444',
          failedAttempts: 0,
          consumed: false,
          hostDeviceId: 'native-host',
        });
        return {
          inviteId: `inv-${rooms.size}`,
          roomId,
          boardId: args.boardId,
          mode: 'native-lan',
          shortCode,
          qrPayload: `tgb://lan?room=${roomId}&port=45124&code=${shortCode}`,
          fingerprint: '1111-2222-3333-4444',
          expiresAt: Date.now() + 60_000,
          singleUse: true,
        } as T;
      }
      if (command === 'peer_accept_request') {
        const req = pendingReqs.get(args.requestId as string)!;
        trusted.add(req.peerId);
        return { peerId: req.peerId, mode: 'native-lan', fingerprint: '5555-6666-7777-8888', establishedAt: Date.now() } as T;
      }
      if (command === 'peer_send_frame') {
        guestEvents.push({
          kind: 'frame',
          peerId: 'native-host',
          frame: { type: args.frameType, payloadText: args.payloadText, seq: 1, timestamp: Date.now() },
        });
        return undefined as T;
      }
      if (command === 'peer_poll_events') return hostEvents.splice(0) as T;
      if (command === 'peer_reconnect') {
        const peerId = args.peerId as string;
        if (revoked.has(peerId)) throw new Error('PEER_REVOKED');
        if (!trusted.has(peerId)) throw new Error('UNTRUSTED_PEER');
        return { peerId, mode: 'native-lan', fingerprint: '5555-6666-7777-8888', establishedAt: Date.now() } as T;
      }
      if (command === 'peer_revoke') {
        revoked.add(args.peerId as string);
        return undefined as T;
      }
      if (command === 'peer_list_trusted') return [] as T;
      return undefined as T;
    },
  };

  const guestGateway: NativeGateway = {
    available: true,
    async invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
      if (command === 'peer_get_identity') {
        return { deviceId: 'native-guest', label: 'Guest', publicKeyB64: 'gpub', fingerprint: '5555-6666-7777-8888' } as T;
      }
      if (command === 'peer_discover_rooms') {
        return Array.from(rooms.entries()).map(([roomId, r]) => ({
          roomId,
          endpoint: r.endpoint,
          fingerprint: r.fingerprint,
          discoveredAt: Date.now(),
        })) as T;
      }
      if (command === 'peer_join_room') {
        let roomId = args.roomId as string | undefined;
        let code = args.shortCode as string | undefined;
        if (args.qrPayload) {
          const url = new URL((args.qrPayload as string).replace('tgb://lan', 'http://lan'));
          roomId = url.searchParams.get('room') ?? undefined;
          code = url.searchParams.get('code') ?? undefined;
        }
        const room = rooms.get(roomId!);
        if (!room) throw new Error('INVITE_EXPIRED');
        if (room.consumed) throw new Error('INVITE_CONSUMED');
        if (room.failedAttempts >= 5) throw new Error('RATE_LIMITED');
        if (code !== room.shortCode) {
          room.failedAttempts += 1;
          throw new Error(room.failedAttempts >= 5 ? 'RATE_LIMITED' : 'INVALID_CODE');
        }
        room.consumed = true;
        const reqId = `req-${roomId}`;
        pendingReqs.set(reqId, { peerId: 'native-guest', peerLabel: 'Guest', roomId: roomId! });
        return {
          requestId: reqId,
          inviteId: room.inviteId,
          roomId: roomId!,
          mode: 'native-lan',
          fingerprint: room.fingerprint,
          status: 'pending_approval',
          peerId: room.hostDeviceId,
        } as T;
      }
      if (command === 'peer_send_frame') {
        hostEvents.push({
          kind: 'frame',
          peerId: 'native-guest',
          frame: { type: args.frameType, payloadText: args.payloadText, seq: 1, timestamp: Date.now() },
        });
        return undefined as T;
      }
      if (command === 'peer_poll_events') return guestEvents.splice(0) as T;
      if (command === 'peer_list_trusted') return [] as T;
      return undefined as T;
    },
  };

  const host = createTransportPort({ nativeGateway: hostGateway, pollIntervalMs: 10 });
  const guest = createTransportPort({ nativeGateway: guestGateway, pollIntervalMs: 10 });

  const hostFrames: TransportFrame[] = [];
  const guestFrames: TransportFrame[] = [];
  host.receive((e) => hostFrames.push(e.frame));
  guest.receive((e) => guestFrames.push(e.frame));

  // 1. Pair by QR
  const qrInvite = await host.invite({ mode: 'native-lan', boardId: 'b-lan' });
  const qrJoin = await guest.join({ mode: 'native-lan', qrPayload: qrInvite.qrPayload });
  const session = await host.accept(qrJoin.requestId);

  await host.send(session.peerId, { type: 'hello', payload: 'from-native-host' });
  await guest.send('native-host', { type: 'ack', payload: 'from-native-guest' });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(guestFrames[0]?.payload, 'from-native-host');
  assert.equal(hostFrames[0]?.payload, 'from-native-guest');

  // 2. Reconnect
  const reconnected = await host.reconnect(session.peerId);
  assert.equal(reconnected.peerId, session.peerId);

  // 3. Pair separately by discovered room + typed short code, testing failed code rate-limiting
  const codeInvite = await host.invite({ mode: 'native-lan', boardId: 'b-lan-2' });
  const discovered = await guest.discoverRooms(100);
  const target = discovered.find((d) => d.roomId === codeInvite.roomId);
  assert.ok(target);

  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      () => guest.join({ mode: 'native-lan', roomId: target!.roomId, endpoint: target!.endpoint, shortCode: 'WRONG1' }),
      (err: unknown) => err instanceof TransportError && err.code === 'INVALID_CODE',
    );
  }
  await assert.rejects(
    () => guest.join({ mode: 'native-lan', roomId: target!.roomId, endpoint: target!.endpoint, shortCode: 'WRONG1' }),
    (err: unknown) => err instanceof TransportError && err.code === 'RATE_LIMITED',
  );

  await host.close();
  await guest.close();
});
