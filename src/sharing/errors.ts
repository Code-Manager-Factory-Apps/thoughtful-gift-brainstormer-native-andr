/**
 * Typed errors for Tier 2 P2P sharing, pairing, scope enforcement, and capacity limits.
 */
export type SharingErrorCode =
  | 'SAMPLE_BOARD_NOT_SHAREABLE'
  | 'BOARD_NOT_FOUND'
  | 'ROOM_NOT_FOUND'
  | 'INVALID_INVITE'
  | 'INVITE_EXPIRED'
  | 'CAPACITY_EXCEEDED'
  | 'PEER_REVOKED'
  | 'PEER_NOT_AUTHORIZED'
  | 'SCOPE_VIOLATION'
  | 'IDENTITY_MISMATCH'
  | 'TRANSPORT_UNAVAILABLE';

export class SharingError extends Error {
  readonly code: SharingErrorCode;

  constructor(code: SharingErrorCode, message: string) {
    super(message);
    this.name = 'SharingError';
    this.code = code;
  }
}
