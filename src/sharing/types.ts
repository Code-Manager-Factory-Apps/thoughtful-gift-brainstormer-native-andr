/**
 * Shared types for Tier 2 P2P board & shortlist sharing, device pairing,
 * pending operations, and per-device voting.
 */
import type {
  GiftIdea,
  PersonProfile,
  Refinement,
  ShortlistEntry,
} from '../contracts.ts';
import type { VoteEntry, VoteValue } from '../storage/index.ts';

export type ShareScope = 'board' | 'shortlist';

export type PeerStatus = 'pending' | 'paired' | 'revoked';

export interface DeviceIdentity {
  deviceId: string;
  displayName: string;
}

export interface PairedDevice {
  deviceId: string;
  displayName: string;
  roomId: string;
  boardId: string;
  scope: ShareScope;
  role: 'host' | 'guest';
  status: PeerStatus;
  pairedAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

export interface ShareInvite {
  roomId: string;
  roomCode: string;
  qrPayload: string;
  boardId: string;
  scope: ShareScope;
  hostDeviceId: string;
  createdAt: string;
  expiresAt: string;
}

export interface JoinResult {
  roomId: string;
  boardId: string;
  scope: ShareScope;
  status: 'pending_approval' | 'paired' | 'rejected';
  hostDeviceId?: string;
}

export interface LogicalClock {
  lamport: number;
  timestamp: string;
  deviceId: string;
}

export type SharedOperationKind =
  | 'add_idea'
  | 'star_idea'
  | 'unstar_idea'
  | 'set_note'
  | 'cast_vote'
  | 'update_profile'
  | 'update_refinement';

export type SharedOperationPayload =
  | { kind: 'add_idea'; idea: GiftIdea }
  | { kind: 'star_idea'; idea: GiftIdea; savedAt: string; personalNote?: string }
  | { kind: 'unstar_idea'; ideaId: string; unstarredAt: string }
  | { kind: 'set_note'; key: string; value: string }
  | { kind: 'cast_vote'; ideaId: string; value: VoteValue }
  | { kind: 'update_profile'; profile: PersonProfile }
  | { kind: 'update_refinement'; refinement: Refinement };

export interface SharedOperation {
  opId: string;
  boardId: string;
  roomId: string;
  scope: ShareScope;
  authorDeviceId: string;
  clock: LogicalClock;
  payload: SharedOperationPayload;
}

export interface PendingChange {
  op: SharedOperation;
  queuedAt: string;
  attempts: number;
}

/**
 * Full-board wire snapshot (only used when scope === 'board').
 */
export interface BoardScopeSnapshot {
  scope: 'board';
  boardId: string;
  roomId: string;
  profile: PersonProfile;
  refinement: Refinement;
  ideas: GiftIdea[];
  shortlist: ShortlistEntry[];
  notes: Record<string, string>;
  votes: Record<string, Record<string, VoteEntry>>;
  updatedAt: string;
}

/**
 * Shortlist-only wire snapshot (used when scope === 'shortlist').
 * Structurally excludes raw `profile`, `refinement`, non-shortlisted `ideas`,
 * `notes` (private board notes), and `personalNote` on shortlist entries.
 */
export interface ShortlistScopeItem {
  idea: GiftIdea;
  savedAt: string;
}

export interface ShortlistScopeSnapshot {
  scope: 'shortlist';
  boardId: string;
  roomId: string;
  shortlist: ShortlistScopeItem[];
  votes: Record<string, Record<string, VoteEntry>>;
  updatedAt: string;
}

export type ScopedSyncSnapshot = BoardScopeSnapshot | ShortlistScopeSnapshot;

export type WirePacket =
  | {
      type: 'ops';
      version: 1;
      roomId: string;
      boardId: string;
      scope: ShareScope;
      senderDeviceId: string;
      operations: SharedOperation[];
    }
  | {
      type: 'snapshot';
      version: 1;
      roomId: string;
      boardId: string;
      scope: ShareScope;
      senderDeviceId: string;
      snapshot: ScopedSyncSnapshot;
    }
  | {
      type: 'revoke';
      version: 1;
      roomId: string;
      boardId: string;
      senderDeviceId: string;
      revokedDeviceId: string;
      revokedAt: string;
    }
  | {
      type: 'roster';
      version: 1;
      roomId: string;
      boardId: string;
      senderDeviceId: string;
      peers: PairedDevice[];
    };

export interface VoteTally {
  ideaId: string;
  upvotes: number;
  downvotes: number;
  score: number;
  voters: Record<string, VoteValue>;
}

export interface RoomState {
  roomId: string;
  boardId: string;
  scope: ShareScope;
  role: 'host' | 'guest';
  hostDeviceId: string;
  roomCode?: string;
  qrPayload?: string;
  maxParticipants: number;
  peers: Record<string, PairedDevice>;
  revokedDevices: Record<string, string>;
  seenOpIds: string[];
  starTombstones: Record<string, LogicalClock>;
  starClocks: Record<string, LogicalClock>;
  noteClocks: Record<string, LogicalClock>;
  voteClocks: Record<string, Record<string, LogicalClock>>;
  profileClock?: LogicalClock;
  refinementClock?: LogicalClock;
}
