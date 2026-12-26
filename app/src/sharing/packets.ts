/**
 * Scoped wire packet builders & validators.
 * Enforces that shortlist-only packets structurally exclude raw `profile` and private `notes`.
 */
import type { PersonProfile } from '../contracts.ts';
import type { BoardRecord, VoteEntry } from '../storage/index.ts';
import { SharingError } from './errors.ts';
import type {
  BoardScopeSnapshot,
  ScopedSyncSnapshot,
  ShareScope,
  SharedOperation,
  ShortlistScopeSnapshot,
  WirePacket,
} from './types.ts';

export function createRedactedShortlistProfile(boardId: string): PersonProfile {
  return {
    id: boardId,
    description: 'Shared shortlist',
    relationship: '',
    interests: [],
    traits: [],
    lifeEvents: [],
    memory: '',
    exclusions: [],
    occasion: '',
    maximumBudgetPence: 0,
  };
}

export function buildScopedSnapshot(
  board: BoardRecord,
  roomId: string,
  scope: ShareScope,
): ScopedSyncSnapshot {
  if (scope === 'shortlist') {
    const shortlistIds = new Set(board.shortlist.map((entry) => entry.idea.id));
    const filteredVotes: Record<string, Record<string, VoteEntry>> = {};
    for (const ideaId of shortlistIds) {
      if (board.votes[ideaId]) {
        filteredVotes[ideaId] = structuredClone(board.votes[ideaId]);
      }
    }

    const snapshot: ShortlistScopeSnapshot = {
      scope: 'shortlist',
      boardId: board.id,
      roomId,
      shortlist: board.shortlist.map((entry) => ({
        idea: structuredClone(entry.idea),
        savedAt: entry.savedAt,
      })),
      votes: filteredVotes,
      updatedAt: board.updatedAt,
    };
    return snapshot;
  }

  const snapshot: BoardScopeSnapshot = {
    scope: 'board',
    boardId: board.id,
    roomId,
    profile: structuredClone(board.profile),
    refinement: structuredClone(board.refinement),
    ideas: structuredClone(board.ideas),
    shortlist: structuredClone(board.shortlist),
    notes: structuredClone(board.notes),
    votes: structuredClone(board.votes),
    updatedAt: board.updatedAt,
  };
  return snapshot;
}

export function isOperationAllowedInScope(
  op: SharedOperation,
  scope: ShareScope,
): boolean {
  if (scope === 'board') return true;
  return (
    op.payload.kind === 'star_idea' ||
    op.payload.kind === 'unstar_idea' ||
    op.payload.kind === 'cast_vote'
  );
}

export function sanitizeOperationForScope(
  op: SharedOperation,
  scope: ShareScope,
): SharedOperation | null {
  if (!isOperationAllowedInScope(op, scope)) {
    return null;
  }

  if (scope === 'shortlist' && op.payload.kind === 'star_idea') {
    return {
      ...structuredClone(op),
      scope: 'shortlist',
      payload: {
        kind: 'star_idea',
        idea: structuredClone(op.payload.idea),
        savedAt: op.payload.savedAt,
        // Strip personalNote in shortlist-only packets so private notes are excluded.
      },
    };
  }

  return structuredClone(op);
}

export function serializePacket(packet: WirePacket): string {
  return JSON.stringify(packet);
}

export function parsePacket(raw: string): WirePacket {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SharingError('SCOPE_VIOLATION', 'Invalid wire packet JSON.');
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('type' in parsed) ||
    !('version' in parsed) ||
    (parsed as { version: unknown }).version !== 1 ||
    !('roomId' in parsed) ||
    !('boardId' in parsed) ||
    !('senderDeviceId' in parsed)
  ) {
    throw new SharingError('SCOPE_VIOLATION', 'Malformed wire packet header.');
  }

  const candidate = parsed as WirePacket;
  if (
    candidate.type !== 'ops' &&
    candidate.type !== 'snapshot' &&
    candidate.type !== 'revoke' &&
    candidate.type !== 'roster'
  ) {
    throw new SharingError('SCOPE_VIOLATION', 'Unsupported wire packet type.');
  }

  return candidate;
}
