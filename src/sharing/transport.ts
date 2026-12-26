/**
 * Transport Port (B6 -> B8 boundary).
 * Offers invite, join, accept, send, receive, listPeers, revoke, and close.
 * Transport authenticates device identity (`senderDeviceId` on received envelopes).
 * Replication authorizes board scope and membership.
 */
import type { DeviceIdentity, ShareScope } from './types.ts';

export interface TransportInviteOptions {
  roomId: string;
  boardId: string;
  scope: ShareScope;
  host: DeviceIdentity;
  expiresInMs?: number;
  maxParticipants?: number;
}

export interface TransportInviteResult {
  roomId: string;
  roomCode: string;
  qrPayload: string;
  expiresAt: string;
}

export interface TransportJoinResult {
  roomId: string;
  boardId: string;
  scope: ShareScope;
  hostDeviceId: string;
  status: 'pending_approval' | 'paired' | 'rejected';
}

export interface TransportPeer {
  deviceId: string;
  displayName: string;
  status: 'pending' | 'paired' | 'revoked';
  joinedAt: string;
}

export interface TransportEnvelope {
  roomId: string;
  /** Authenticated by the transport layer; never trusted from unverified payload alone. */
  senderDeviceId: string;
  receivedAt: string;
  payload: string;
}

export type TransportReceiveHandler = (envelope: TransportEnvelope) => void | Promise<void>;

export interface TransportPort {
  invite(options: TransportInviteOptions): Promise<TransportInviteResult>;
  join(inviteOrCode: string, device: DeviceIdentity): Promise<TransportJoinResult>;
  accept(roomId: string, peerDeviceId: string): Promise<TransportPeer>;
  reject?(roomId: string, peerDeviceId: string, reason?: string): Promise<void>;
  send(roomId: string, targetPeerId: string | '*', payload: string): Promise<void>;
  receive(handler: TransportReceiveHandler): () => void;
  listPeers(roomId: string): Promise<TransportPeer[]>;
  revoke(roomId: string, peerDeviceId: string): Promise<void>;
  close(roomId?: string): Promise<void>;
}
