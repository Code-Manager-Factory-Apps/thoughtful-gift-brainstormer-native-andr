import type { NativeGateway } from '../contracts.ts';
import { TransportError } from './types.ts';
import type {
  DeviceIdentity,
  DiscoveredRoom,
  JoinSession,
  PairingInvite,
  PeerSession,
  PendingJoinRequest,
  TransportFrame,
  TrustedPeer,
} from './types.ts';

export interface NativeLanEvent {
  kind: 'frame' | 'pending_request' | 'peer_state';
  peerId?: string;
  frame?: { type: string; payloadText?: string; payloadB64?: string; seq: number; timestamp: number };
  request?: PendingJoinRequest;
  status?: 'connected' | 'disconnected' | 'revoked';
  reason?: string;
}

export interface NativePeerBridge {
  readonly available: boolean;
  getIdentity(): Promise<DeviceIdentity>;
  createInvite(boardId: string, ttlMs: number, hostLabel: string): Promise<PairingInvite>;
  discoverRooms(timeoutMs: number): Promise<DiscoveredRoom[]>;
  joinRoom(args: {
    qrPayload?: string;
    shortCode?: string;
    roomId?: string;
    endpoint?: string;
    peerLabel: string;
  }): Promise<JoinSession>;
  acceptRequest(requestId: string): Promise<PeerSession>;
  rejectRequest(requestId: string, reason?: string): Promise<void>;
  sendFrame(peerId: string, frame: TransportFrame): Promise<void>;
  pollEvents(): Promise<NativeLanEvent[]>;
  listPeers(): Promise<TrustedPeer[]>;
  revokePeer(peerId: string): Promise<void>;
  reconnectPeer(peerId: string): Promise<PeerSession>;
  closeAll(): Promise<void>;
}

function mapNativeError(error: unknown): never {
  if (error instanceof TransportError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const codes = [
    'INVITE_EXPIRED',
    'INVITE_CONSUMED',
    'INVALID_CODE',
    'RATE_LIMITED',
    'REPLAY_DETECTED',
    'PEER_REVOKED',
    'UNTRUSTED_PEER',
    'HOST_REJECTED',
    'SESSION_CLOSED',
    'INVALID_PAYLOAD',
  ] as const;
  for (const code of codes) {
    if (message.includes(code)) {
      throw new TransportError(code, message);
    }
  }
  throw new TransportError('SESSION_CLOSED', message);
}

export function createNativePeerBridge(gateway: NativeGateway): NativePeerBridge {
  const requireNative = (): void => {
    if (!gateway.available) {
      throw new TransportError(
        'NATIVE_UNAVAILABLE',
        'LAN discovery and native pairing require the Tauri native host; use offline WebRTC in the browser.',
      );
    }
  };

  const invokeSafe = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    requireNative();
    try {
      return await gateway.invoke<T>(command, args);
    } catch (error) {
      mapNativeError(error);
    }
  };

  return {
    get available(): boolean {
      return gateway.available;
    },
    getIdentity() {
      return invokeSafe<DeviceIdentity>('peer_get_identity');
    },
    createInvite(boardId, ttlMs, hostLabel) {
      return invokeSafe<PairingInvite>('peer_create_invite', { boardId, ttlMs, hostLabel });
    },
    discoverRooms(timeoutMs) {
      return invokeSafe<DiscoveredRoom[]>('peer_discover_rooms', { timeoutMs });
    },
    joinRoom(args) {
      return invokeSafe<JoinSession>('peer_join_room', args);
    },
    acceptRequest(requestId) {
      return invokeSafe<PeerSession>('peer_accept_request', { requestId });
    },
    rejectRequest(requestId, reason) {
      return invokeSafe<void>('peer_reject_request', { requestId, reason });
    },
    sendFrame(peerId, frame) {
      const isBytes = frame.payload instanceof Uint8Array;
      let payloadB64: string | undefined;
      if (isBytes) {
        let bin = '';
        const bytes = frame.payload as Uint8Array;
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
        payloadB64 = btoa(bin);
      }
      return invokeSafe<void>('peer_send_frame', {
        peerId,
        frameType: frame.type,
        payloadText: isBytes ? undefined : (frame.payload as string),
        payloadB64,
      });
    },
    pollEvents() {
      return invokeSafe<NativeLanEvent[]>('peer_poll_events');
    },
    listPeers() {
      return invokeSafe<TrustedPeer[]>('peer_list_trusted');
    },
    revokePeer(peerId) {
      return invokeSafe<void>('peer_revoke', { peerId });
    },
    reconnectPeer(peerId) {
      return invokeSafe<PeerSession>('peer_reconnect', { peerId });
    },
    closeAll() {
      if (!gateway.available) return Promise.resolve();
      return invokeSafe<void>('peer_close_all');
    },
  };
}
