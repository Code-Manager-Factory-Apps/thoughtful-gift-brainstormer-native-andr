/**
 * Authenticated device pairing and transport contracts (Slice 6 -> Slice 8).
 * Supports native LAN discovery/sessions and offline WebRTC data channels
 * without hosted signaling, STUN, or TURN.
 */

export type TransportMode = 'native-lan' | 'webrtc-offline';

export type TransportErrorCode =
  | 'INVITE_EXPIRED'
  | 'INVITE_CONSUMED'
  | 'INVALID_CODE'
  | 'RATE_LIMITED'
  | 'REPLAY_DETECTED'
  | 'PEER_REVOKED'
  | 'UNTRUSTED_PEER'
  | 'HOST_REJECTED'
  | 'NATIVE_UNAVAILABLE'
  | 'WEBRTC_UNAVAILABLE'
  | 'SESSION_CLOSED'
  | 'INVALID_PAYLOAD';

export class TransportError extends Error {
  readonly code: TransportErrorCode;

  constructor(code: TransportErrorCode, message: string) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}

export interface DeviceIdentity {
  deviceId: string;
  label: string;
  publicKeyB64: string;
  fingerprint: string;
}

export interface InviteOptions {
  mode: TransportMode;
  boardId: string;
  ttlMs?: number;
  hostLabel?: string;
}

export interface PairingInvite {
  inviteId: string;
  roomId: string;
  boardId: string;
  mode: TransportMode;
  shortCode?: string;
  qrPayload: string;
  offerPayload?: string;
  fingerprint: string;
  expiresAt: number;
  singleUse: true;
}

export interface DiscoveredRoom {
  roomId: string;
  endpoint: string;
  fingerprint: string;
  discoveredAt: number;
}

export interface JoinInput {
  mode: TransportMode;
  qrPayload?: string;
  shortCode?: string;
  roomId?: string;
  endpoint?: string;
  offerPayload?: string;
  peerLabel?: string;
}

export interface JoinSession {
  requestId: string;
  inviteId: string;
  roomId: string;
  mode: TransportMode;
  fingerprint: string;
  answerPayload?: string;
  status: 'pending_approval' | 'awaiting_answer' | 'connected';
  peerId?: string;
}

export interface PendingJoinRequest {
  requestId: string;
  inviteId: string;
  roomId: string;
  peerId: string;
  peerLabel: string;
  fingerprint: string;
  receivedAt: number;
}

export type PeerStatus = 'connected' | 'disconnected' | 'revoked';

export interface TrustedPeer {
  peerId: string;
  label: string;
  fingerprint: string;
  publicKeyB64: string;
  pairedAt: number;
  lastSeenAt: number;
  status: PeerStatus;
  mode: TransportMode;
  endpoint?: string;
}

export interface PeerSession {
  peerId: string;
  mode: TransportMode;
  fingerprint: string;
  establishedAt: number;
}

export interface TransportFrame {
  type: string;
  payload: Uint8Array | string;
  seq?: number;
  timestamp?: number;
}

export interface ReceiveEvent {
  peerId: string;
  frame: TransportFrame;
  seq: number;
  receivedAt: number;
}

export interface PeerStateEvent {
  peerId: string;
  status: PeerStatus;
  reason?: string;
}

export interface TransportPort {
  getIdentity(): Promise<DeviceIdentity>;
  invite(options: InviteOptions): Promise<PairingInvite>;
  discoverRooms(timeoutMs?: number): Promise<DiscoveredRoom[]>;
  join(input: JoinInput): Promise<JoinSession>;
  accept(requestId: string): Promise<PeerSession>;
  reject(requestId: string, reason?: string): Promise<void>;
  completeAnswer(inviteId: string, answerPayload: string): Promise<PendingJoinRequest>;
  send(peerId: string, frame: TransportFrame): Promise<void>;
  receive(listener: (event: ReceiveEvent) => void): () => void;
  onPendingRequest(listener: (request: PendingJoinRequest) => void): () => void;
  onPeerStateChange(listener: (event: PeerStateEvent) => void): () => void;
  listPeers(): Promise<TrustedPeer[]>;
  revoke(peerId: string): Promise<void>;
  reconnect(peerId: string): Promise<PeerSession>;
  close(): Promise<void>;
}
