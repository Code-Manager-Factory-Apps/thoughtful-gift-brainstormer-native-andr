/**
 * Public entry point for Tier 2 P2P Board & Shortlist Sharing (B8).
 */
export * from './errors.ts';
export * from './types.ts';
export * from './transport.ts';
export {
  buildScopedSnapshot,
  createRedactedShortlistProfile,
  isOperationAllowedInScope,
  parsePacket,
  sanitizeOperationForScope,
  serializePacket,
} from './packets.ts';
export {
  applyOperationToBoard,
  applyScopedSnapshot,
  compareClocks,
  tallyVotes,
} from './reconcile.ts';
export {
  DEFAULT_MAX_PARTICIPANTS,
  SharingService,
  type InviteOptions,
  type SharingErrorListener,
  type SharingServiceOptions,
  type SyncResult,
} from './service.ts';
