import type { NativeGateway, StorageAdapter } from '../contracts.ts';
import {
  ReplayGuard,
  decryptFrame,
  encryptFrame,
  generateEcdhKeyPair,
  randomId,
} from './crypto.ts';
import type { EncryptedEnvelope, SessionCryptoKeys } from './crypto.ts';
import { createNativePeerBridge } from './nativeBridge.ts';
import type { NativePeerBridge } from './nativeBridge.ts';
import { TransportError } from './types.ts';
import type {
  DeviceIdentity,
  DiscoveredRoom,
  InviteOptions,
  JoinInput,
  JoinSession,
  PairingInvite,
  PeerSession,
  PeerStateEvent,
  PendingJoinRequest,
  ReceiveEvent,
  TransportFrame,
  TransportPort,
  TrustedPeer,
} from './types.ts';
import {
  acceptHostOfflineOffer,
  completeHostOfflineAnswer,
  createHostOfflineOffer,
  defaultRtcFactory,
} from './webrtc.ts';
import type {
  ActiveWebRtcLink,
  HostWebRtcPending,
  RtcDataChannelLike,
  RtcFactory,
  RtcPeerConnectionLike,
} from './webrtc.ts';

const STORAGE_PEERS_KEY = 'tgb.transport.trustedPeers.v1';
const STORAGE_REVOKED_KEY = 'tgb.transport.revokedPeers.v1';
const STORAGE_IDENTITY_KEY = 'tgb.transport.identity.v1';
const DEFAULT_INVITE_TTL_MS = 5 * 60 * 1000;

export interface TransportManagerOptions {
  nativeGateway: NativeGateway;
  storage?: StorageAdapter;
  deviceLabel?: string;
  rtcFactory?: RtcFactory;
  now?: () => number;
  pollIntervalMs?: number;
}

interface WebRtcSessionState {
  peerId: string;
  pc: RtcPeerConnectionLike;
  channel: RtcDataChannelLike;
  keys: SessionCryptoKeys;
  replayGuard: ReplayGuard;
  txSeq: number;
  fingerprint: string;
  approved: boolean;
  bufferedMessages: string[];
}

interface PendingWebRtcApproval {
  request: PendingJoinRequest;
  link: ActiveWebRtcLink;
  session: WebRtcSessionState;
}

function createMemoryStorage(): StorageAdapter {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
    subscribe() {
      return () => {};
    },
  };
}

export function createTransportPort(options: TransportManagerOptions): TransportPort {
  const storage = options.storage ?? createMemoryStorage();
  const nativeBridge: NativePeerBridge = createNativePeerBridge(options.nativeGateway);
  const rtcFactory: RtcFactory = options.rtcFactory ?? defaultRtcFactory;
  const now = options.now ?? (() => Date.now());
  const defaultLabel = options.deviceLabel ?? 'This device';
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  let cachedIdentity: DeviceIdentity | null = null;
  let loadedPersistence = false;
  const trustedPeers = new Map<string, TrustedPeer>();
  const revokedPeers = new Set<string>();

  const pendingWebRtcInvites = new Map<string, HostWebRtcPending>();
  const pendingWebRtcApprovals = new Map<string, PendingWebRtcApproval>();
  const webRtcSessions = new Map<string, WebRtcSessionState>();

  const receiveListeners = new Set<(event: ReceiveEvent) => void>();
  const pendingListeners = new Set<(request: PendingJoinRequest) => void>();
  const stateListeners = new Set<(event: PeerStateEvent) => void>();

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  async function ensurePersistenceLoaded(): Promise<void> {
    if (loadedPersistence) return;
    loadedPersistence = true;

    const rawPeers = await storage.get(STORAGE_PEERS_KEY);
    if (rawPeers) {
      try {
        const list = JSON.parse(rawPeers) as TrustedPeer[];
        for (const peer of list) {
          trustedPeers.set(peer.peerId, {
            ...peer,
            status: peer.status === 'revoked' ? 'revoked' : 'disconnected',
          });
        }
      } catch {
        // Ignore corrupted peer cache; start clean.
      }
    }

    const rawRevoked = await storage.get(STORAGE_REVOKED_KEY);
    if (rawRevoked) {
      try {
        const list = JSON.parse(rawRevoked) as string[];
        for (const id of list) revokedPeers.add(id);
      } catch {
        // Ignore corrupted revocation cache.
      }
    }
  }

  async function savePersistence(): Promise<void> {
    await storage.set(STORAGE_PEERS_KEY, JSON.stringify(Array.from(trustedPeers.values())));
    await storage.set(STORAGE_REVOKED_KEY, JSON.stringify(Array.from(revokedPeers.values())));
  }

  function emitReceive(event: ReceiveEvent): void {
    for (const listener of receiveListeners) listener(event);
  }

  function emitPending(request: PendingJoinRequest): void {
    for (const listener of pendingListeners) listener(request);
  }

  function emitPeerState(event: PeerStateEvent): void {
    for (const listener of stateListeners) listener(event);
  }

  function ensureNativePoller(): void {
    if (!nativeBridge.available || pollTimer || closed) return;
    if (receiveListeners.size === 0 && pendingListeners.size === 0 && stateListeners.size === 0) return;

    pollTimer = setInterval(async () => {
      if (closed) return;
      try {
        const events = await nativeBridge.pollEvents();
        for (const ev of events) {
          if (ev.kind === 'frame' && ev.peerId && ev.frame) {
            if (revokedPeers.has(ev.peerId)) continue;
            let payload: Uint8Array | string = ev.frame.payloadText ?? '';
            if (ev.frame.payloadB64) {
              const bin = atob(ev.frame.payloadB64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
              payload = bytes;
            }
            emitReceive({
              peerId: ev.peerId,
              seq: ev.frame.seq,
              receivedAt: now(),
              frame: {
                type: ev.frame.type,
                payload,
                seq: ev.frame.seq,
                timestamp: ev.frame.timestamp,
              },
            });
          } else if (ev.kind === 'pending_request' && ev.request) {
            emitPending(ev.request);
          } else if (ev.kind === 'peer_state' && ev.peerId && ev.status) {
            emitPeerState({ peerId: ev.peerId, status: ev.status, reason: ev.reason });
          }
        }
      } catch {
        // Native poller tolerates transient shutdown errors.
      }
    }, pollIntervalMs);
  }

  function maybeStopPoller(): void {
    if (
      pollTimer &&
      receiveListeners.size === 0 &&
      pendingListeners.size === 0 &&
      stateListeners.size === 0
    ) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function processIncomingWebRtcRaw(session: WebRtcSessionState, raw: string): Promise<void> {
    if (revokedPeers.has(session.peerId)) {
      throw new TransportError('PEER_REVOKED', `Peer ${session.peerId} has been revoked.`);
    }
    const peer = trustedPeers.get(session.peerId);
    if (!peer || peer.status === 'revoked') {
      throw new TransportError('UNTRUSTED_PEER', `Peer ${session.peerId} is not trusted.`);
    }
    let envelope: EncryptedEnvelope;
    try {
      envelope = JSON.parse(raw) as EncryptedEnvelope;
    } catch {
      throw new TransportError('INVALID_PAYLOAD', 'Malformed JSON frame on WebRTC channel.');
    }
    session.replayGuard.checkAndMark(envelope.seq);
    const frame = await decryptFrame(session.keys.rxKey, session.keys.rxDir, envelope);
    peer.lastSeenAt = now();
    emitReceive({
      peerId: session.peerId,
      frame,
      seq: envelope.seq,
      receivedAt: now(),
    });
  }

  function attachWebRtcChannel(session: WebRtcSessionState): void {
    const { channel, peerId } = session;
    channel.onmessage = (event) => {
      if (!session.approved) {
        session.bufferedMessages.push(event.data);
        return;
      }
      void processIncomingWebRtcRaw(session, event.data).catch(() => {
        // Replay/auth errors drop the invalid frame without crashing the listener loop.
      });
    };
    channel.onclose = () => {
      const peer = trustedPeers.get(peerId);
      if (peer && peer.status !== 'revoked') {
        peer.status = 'disconnected';
        emitPeerState({ peerId, status: 'disconnected', reason: 'channel_closed' });
      }
    };
    channel.onopen = () => {
      const peer = trustedPeers.get(peerId);
      if (peer && peer.status !== 'revoked' && session.approved) {
        peer.status = 'connected';
        emitPeerState({ peerId, status: 'connected' });
      }
    };
  }

  async function getIdentity(): Promise<DeviceIdentity> {
    await ensurePersistenceLoaded();
    if (cachedIdentity) return cachedIdentity;

    if (nativeBridge.available) {
      cachedIdentity = await nativeBridge.getIdentity();
      return cachedIdentity;
    }

    const stored = await storage.get(STORAGE_IDENTITY_KEY);
    if (stored) {
      try {
        cachedIdentity = JSON.parse(stored) as DeviceIdentity;
        return cachedIdentity;
      } catch {
        // Regenerate if corrupted.
      }
    }

    const kp = await generateEcdhKeyPair(false);
    cachedIdentity = {
      deviceId: `web-${randomId(8)}`,
      label: defaultLabel,
      publicKeyB64: kp.publicKeyB64,
      fingerprint: kp.fingerprint,
    };
    await storage.set(STORAGE_IDENTITY_KEY, JSON.stringify(cachedIdentity));
    return cachedIdentity;
  }

  return {
    getIdentity,

    async invite(inviteOptions: InviteOptions): Promise<PairingInvite> {
      await ensurePersistenceLoaded();
      const ttlMs = inviteOptions.ttlMs ?? DEFAULT_INVITE_TTL_MS;
      const hostLabel = inviteOptions.hostLabel ?? defaultLabel;

      if (inviteOptions.mode === 'native-lan') {
        return nativeBridge.createInvite(inviteOptions.boardId, ttlMs, hostLabel);
      }

      const identity = await getIdentity();
      const inviteId = `inv-${randomId(8)}`;
      const roomId = `room-${randomId(8)}`;
      const expiresAt = now() + ttlMs;
      const pending = await createHostOfflineOffer(rtcFactory, {
        inviteId,
        roomId,
        boardId: inviteOptions.boardId,
        identity,
        hostLabel,
        expiresAt,
      });
      pendingWebRtcInvites.set(inviteId, pending);

      return {
        inviteId,
        roomId,
        boardId: inviteOptions.boardId,
        mode: 'webrtc-offline',
        qrPayload: `tgb://webrtc-offer/${pending.offerPayload}`,
        offerPayload: pending.offerPayload,
        fingerprint: identity.fingerprint,
        expiresAt,
        singleUse: true,
      };
    },

    async discoverRooms(timeoutMs = 1500): Promise<DiscoveredRoom[]> {
      return nativeBridge.discoverRooms(timeoutMs);
    },

    async join(input: JoinInput): Promise<JoinSession> {
      await ensurePersistenceLoaded();
      const peerLabel = input.peerLabel ?? defaultLabel;

      if (input.mode === 'native-lan') {
        return nativeBridge.joinRoom({
          qrPayload: input.qrPayload,
          shortCode: input.shortCode,
          roomId: input.roomId,
          endpoint: input.endpoint,
          peerLabel,
        });
      }

      const offerPayload = input.offerPayload ?? input.qrPayload;
      if (!offerPayload) {
        throw new TransportError('INVALID_PAYLOAD', 'Offline WebRTC join requires an offerPayload or qrPayload.');
      }

      const identity = await getIdentity();
      const accepted = await acceptHostOfflineOffer(rtcFactory, offerPayload, identity, peerLabel, now());
      if (revokedPeers.has(accepted.offer.hostId)) {
        accepted.pc.close();
        throw new TransportError('PEER_REVOKED', `Host ${accepted.offer.hostId} has been revoked.`);
      }

      const hostPeer: TrustedPeer = {
        peerId: accepted.offer.hostId,
        label: accepted.offer.hostLabel,
        fingerprint: accepted.hostFingerprint,
        publicKeyB64: accepted.offer.hostIdentityPubB64,
        pairedAt: now(),
        lastSeenAt: now(),
        status: 'disconnected',
        mode: 'webrtc-offline',
      };
      trustedPeers.set(hostPeer.peerId, hostPeer);
      await savePersistence();

      void accepted.linkPromise
        .then((link) => {
          if (revokedPeers.has(link.peerId)) {
            link.channel.close();
            link.pc.close();
            return;
          }
          const session: WebRtcSessionState = {
            peerId: link.peerId,
            pc: link.pc,
            channel: link.channel,
            keys: link.keys,
            replayGuard: new ReplayGuard(),
            txSeq: 0,
            fingerprint: link.fingerprint,
            approved: true,
            bufferedMessages: [],
          };
          webRtcSessions.set(link.peerId, session);
          attachWebRtcChannel(session);
          if (link.channel.readyState === 'open') {
            hostPeer.status = 'connected';
            emitPeerState({ peerId: link.peerId, status: 'connected' });
          }
        })
        .catch(() => {
          // Join timed out or closed before channel opened.
        });

      return {
        requestId: `req-${randomId(8)}`,
        inviteId: accepted.offer.inviteId,
        roomId: accepted.offer.roomId,
        mode: 'webrtc-offline',
        fingerprint: accepted.sas,
        answerPayload: accepted.answerPayload,
        status: 'awaiting_answer',
        peerId: accepted.offer.hostId,
      };
    },

    async completeAnswer(inviteId: string, answerPayload: string): Promise<PendingJoinRequest> {
      await ensurePersistenceLoaded();
      const pending = pendingWebRtcInvites.get(inviteId);
      if (!pending) {
        throw new TransportError('INVALID_PAYLOAD', `Unknown invite ${inviteId}.`);
      }

      const link = await completeHostOfflineAnswer(pending, answerPayload, now());
      if (revokedPeers.has(link.peerId)) {
        link.channel.close();
        link.pc.close();
        throw new TransportError('PEER_REVOKED', `Peer ${link.peerId} has been revoked.`);
      }

      const requestId = `req-${randomId(8)}`;
      const request: PendingJoinRequest = {
        requestId,
        inviteId,
        roomId: pending.roomId,
        peerId: link.peerId,
        peerLabel: link.peerLabel,
        fingerprint: link.sas,
        receivedAt: now(),
      };

      const session: WebRtcSessionState = {
        peerId: link.peerId,
        pc: link.pc,
        channel: link.channel,
        keys: link.keys,
        replayGuard: new ReplayGuard(),
        txSeq: 0,
        fingerprint: link.fingerprint,
        approved: false,
        bufferedMessages: [],
      };
      attachWebRtcChannel(session);

      pendingWebRtcApprovals.set(requestId, { request, link, session });
      emitPending(request);
      return request;
    },

    async accept(requestId: string): Promise<PeerSession> {
      await ensurePersistenceLoaded();
      const pendingApproval = pendingWebRtcApprovals.get(requestId);
      if (!pendingApproval) {
        return nativeBridge.acceptRequest(requestId);
      }

      pendingWebRtcApprovals.delete(requestId);
      const { request, link, session } = pendingApproval;
      if (revokedPeers.has(request.peerId)) {
        link.channel.close();
        link.pc.close();
        throw new TransportError('PEER_REVOKED', `Peer ${request.peerId} has been revoked.`);
      }

      session.approved = true;
      webRtcSessions.set(request.peerId, session);

      const isOpen = link.channel.readyState === 'open';
      const trusted: TrustedPeer = {
        peerId: request.peerId,
        label: request.peerLabel,
        fingerprint: link.fingerprint,
        publicKeyB64: link.peerIdentityPubB64,
        pairedAt: now(),
        lastSeenAt: now(),
        status: isOpen ? 'connected' : 'disconnected',
        mode: 'webrtc-offline',
      };
      trustedPeers.set(request.peerId, trusted);
      await savePersistence();

      if (isOpen) {
        emitPeerState({ peerId: request.peerId, status: 'connected' });
      }

      for (const buffered of session.bufferedMessages.splice(0)) {
        await processIncomingWebRtcRaw(session, buffered).catch(() => {});
      }

      return {
        peerId: request.peerId,
        mode: 'webrtc-offline',
        fingerprint: request.fingerprint,
        establishedAt: now(),
      };
    },

    async reject(requestId: string, reason?: string): Promise<void> {
      const pendingApproval = pendingWebRtcApprovals.get(requestId);
      if (!pendingApproval) {
        return nativeBridge.rejectRequest(requestId, reason);
      }
      pendingWebRtcApprovals.delete(requestId);
      pendingApproval.link.channel.close();
      pendingApproval.link.pc.close();
    },

    async send(peerId: string, frame: TransportFrame): Promise<void> {
      await ensurePersistenceLoaded();
      if (revokedPeers.has(peerId)) {
        throw new TransportError('PEER_REVOKED', `Peer ${peerId} has been revoked.`);
      }

      const session = webRtcSessions.get(peerId);
      if (session) {
        if (!session.approved) {
          throw new TransportError('UNTRUSTED_PEER', `Peer ${peerId} is awaiting host approval.`);
        }
        if (session.channel.readyState !== 'open') {
          throw new TransportError('SESSION_CLOSED', `WebRTC channel to ${peerId} is not open.`);
        }
        session.txSeq += 1;
        const envelope = await encryptFrame(
          session.keys.txKey,
          session.keys.txDir,
          session.txSeq,
          frame,
        );
        session.channel.send(JSON.stringify(envelope));
        return;
      }

      const trusted = trustedPeers.get(peerId);
      if (trusted?.mode === 'webrtc-offline') {
        throw new TransportError('SESSION_CLOSED', `No active WebRTC session for ${peerId}.`);
      }

      return nativeBridge.sendFrame(peerId, frame);
    },

    receive(listener: (event: ReceiveEvent) => void): () => void {
      receiveListeners.add(listener);
      ensureNativePoller();
      return () => {
        receiveListeners.delete(listener);
        maybeStopPoller();
      };
    },

    onPendingRequest(listener: (request: PendingJoinRequest) => void): () => void {
      pendingListeners.add(listener);
      ensureNativePoller();
      return () => {
        pendingListeners.delete(listener);
        maybeStopPoller();
      };
    },

    onPeerStateChange(listener: (event: PeerStateEvent) => void): () => void {
      stateListeners.add(listener);
      ensureNativePoller();
      return () => {
        stateListeners.delete(listener);
        maybeStopPoller();
      };
    },

    async listPeers(): Promise<TrustedPeer[]> {
      await ensurePersistenceLoaded();
      const merged = new Map<string, TrustedPeer>();
      for (const peer of trustedPeers.values()) {
        merged.set(peer.peerId, { ...peer });
      }
      if (nativeBridge.available) {
        const nativePeers = await nativeBridge.listPeers();
        for (const peer of nativePeers) {
          merged.set(peer.peerId, peer);
        }
      }
      return Array.from(merged.values());
    },

    async revoke(peerId: string): Promise<void> {
      await ensurePersistenceLoaded();
      revokedPeers.add(peerId);

      const session = webRtcSessions.get(peerId);
      if (session) {
        webRtcSessions.delete(peerId);
        session.channel.close();
        session.pc.close();
      }

      const peer = trustedPeers.get(peerId);
      if (peer) {
        peer.status = 'revoked';
        await savePersistence();
        emitPeerState({ peerId, status: 'revoked', reason: 'unpaired' });
      } else {
        await savePersistence();
      }

      if (nativeBridge.available && peer?.mode !== 'webrtc-offline') {
        await nativeBridge.revokePeer(peerId).catch(() => {});
      }
    },

    async reconnect(peerId: string): Promise<PeerSession> {
      await ensurePersistenceLoaded();
      if (revokedPeers.has(peerId)) {
        throw new TransportError('PEER_REVOKED', `Peer ${peerId} has been revoked.`);
      }

      const session = webRtcSessions.get(peerId);
      if (session && session.channel.readyState === 'open') {
        return {
          peerId,
          mode: 'webrtc-offline',
          fingerprint: session.fingerprint,
          establishedAt: now(),
        };
      }

      const peer = trustedPeers.get(peerId);
      if (peer?.mode === 'webrtc-offline') {
        throw new TransportError(
          'SESSION_CLOSED',
          'Offline WebRTC peers require a fresh offer/answer exchange to reconnect.',
        );
      }

      if (nativeBridge.available) {
        return nativeBridge.reconnectPeer(peerId);
      }

      throw new TransportError('UNTRUSTED_PEER', `Unknown peer ${peerId}.`);
    },

    async close(): Promise<void> {
      closed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const session of webRtcSessions.values()) {
        session.channel.close();
        session.pc.close();
      }
      webRtcSessions.clear();
      for (const pending of pendingWebRtcInvites.values()) {
        pending.channel.close();
        pending.pc.close();
      }
      pendingWebRtcInvites.clear();
      for (const approval of pendingWebRtcApprovals.values()) {
        approval.link.channel.close();
        approval.link.pc.close();
      }
      pendingWebRtcApprovals.clear();
      await nativeBridge.closeAll();
    },
  };
}
