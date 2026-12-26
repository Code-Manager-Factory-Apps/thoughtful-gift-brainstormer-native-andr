/**
 * Deterministic conflict resolution and operation application for replicated boards.
 * - Idempotent operation log (`seenOpIds`) ensures replayed operations/votes count once.
 * - Per-device voting (`votes[ideaId][deviceId]`) with LWW logical clock.
 * - Per-idea star/unstar LWW-Element-Set with tombstones.
 * - Per-key notes LWW (board scope only).
 */
import {
  CURRENT_SCHEMA_VERSION,
  mergeBoardRecords,
  type BoardRecord,
  type VoteEntry,
} from '../storage/index.ts';
import { SharingError } from './errors.ts';
import { createRedactedShortlistProfile, isOperationAllowedInScope } from './packets.ts';
import type {
  LogicalClock,
  RoomState,
  ScopedSyncSnapshot,
  SharedOperation,
  VoteTally,
} from './types.ts';

export function compareClocks(a: LogicalClock, b: LogicalClock): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp > b.timestamp ? 1 : -1;
  }
  if (a.lamport !== b.lamport) {
    return a.lamport > b.lamport ? 1 : -1;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId > b.deviceId ? 1 : -1;
  }
  return 0;
}

function isNewerClock(candidate: LogicalClock, existing?: LogicalClock): boolean {
  if (!existing) return true;
  return compareClocks(candidate, existing) > 0;
}

export function applyOperationToBoard(
  board: BoardRecord,
  room: RoomState,
  op: SharedOperation,
): { board: BoardRecord; applied: boolean } {
  if (room.revokedDevices[op.authorDeviceId]) {
    throw new SharingError(
      'PEER_REVOKED',
      `Device "${op.authorDeviceId}" has been revoked and cannot update board "${board.id}".`,
    );
  }

  if (!isOperationAllowedInScope(op, room.scope)) {
    throw new SharingError(
      'SCOPE_VIOLATION',
      `Operation "${op.payload.kind}" is not permitted in "${room.scope}" scope.`,
    );
  }

  if (room.seenOpIds.includes(op.opId)) {
    return { board, applied: false };
  }

  room.seenOpIds.push(op.opId);
  const next = structuredClone(board);
  const payload = op.payload;

  switch (payload.kind) {
    case 'add_idea': {
      if (!next.ideas.some((item) => item.id === payload.idea.id)) {
        next.ideas.push(structuredClone(payload.idea));
      }
      break;
    }

    case 'star_idea': {
      const ideaId = payload.idea.id;
      const latestClock = latestStarOrTombstoneClock(room, ideaId);
      if (!isNewerClock(op.clock, latestClock)) {
        return { board, applied: false };
      }
      room.starClocks[ideaId] = structuredClone(op.clock);
      delete room.starTombstones[ideaId];

      const existingIdx = next.shortlist.findIndex((entry) => entry.idea.id === ideaId);
      const entry = {
        idea: structuredClone(payload.idea),
        personalNote: room.scope === 'board' ? (payload.personalNote ?? '') : '',
        savedAt: payload.savedAt,
      };
      if (existingIdx >= 0) {
        next.shortlist[existingIdx] = entry;
      } else {
        next.shortlist.push(entry);
      }

      if (!next.ideas.some((item) => item.id === ideaId)) {
        next.ideas.push(structuredClone(payload.idea));
      }
      break;
    }

    case 'unstar_idea': {
      const ideaId = payload.ideaId;
      const latestClock = latestStarOrTombstoneClock(room, ideaId);
      if (!isNewerClock(op.clock, latestClock)) {
        return { board, applied: false };
      }
      room.starTombstones[ideaId] = structuredClone(op.clock);
      delete room.starClocks[ideaId];
      next.shortlist = next.shortlist.filter((entry) => entry.idea.id !== ideaId);
      break;
    }

    case 'set_note': {
      const existingClock = room.noteClocks[payload.key];
      if (!isNewerClock(op.clock, existingClock)) {
        return { board, applied: false };
      }
      room.noteClocks[payload.key] = structuredClone(op.clock);
      next.notes[payload.key] = payload.value;
      break;
    }

    case 'cast_vote': {
      const voterId = op.authorDeviceId;
      const ideaClocks = (room.voteClocks[payload.ideaId] ??= {});
      const existingClock = ideaClocks[voterId];
      if (!isNewerClock(op.clock, existingClock)) {
        return { board, applied: false };
      }
      ideaClocks[voterId] = structuredClone(op.clock);
      const ideaVotes = (next.votes[payload.ideaId] ??= {});
      ideaVotes[voterId] = {
        ideaId: payload.ideaId,
        voterId,
        value: payload.value,
        updatedAt: op.clock.timestamp,
      };
      break;
    }

    case 'update_profile': {
      if (!isNewerClock(op.clock, room.profileClock)) {
        return { board, applied: false };
      }
      room.profileClock = structuredClone(op.clock);
      next.profile = structuredClone(payload.profile);
      break;
    }

    case 'update_refinement': {
      if (!isNewerClock(op.clock, room.refinementClock)) {
        return { board, applied: false };
      }
      room.refinementClock = structuredClone(op.clock);
      next.refinement = structuredClone(payload.refinement);
      break;
    }
  }

  if (op.clock.timestamp > next.updatedAt) {
    next.updatedAt = op.clock.timestamp;
  }

  return { board: next, applied: true };
}

function latestStarOrTombstoneClock(
  room: RoomState,
  ideaId: string,
): LogicalClock | undefined {
  const starClock = room.starClocks[ideaId];
  const tombClock = room.starTombstones[ideaId];
  if (!starClock) return tombClock;
  if (!tombClock) return starClock;
  return compareClocks(starClock, tombClock) >= 0 ? starClock : tombClock;
}

export function applyScopedSnapshot(
  localBoard: BoardRecord | null,
  room: RoomState,
  snapshot: ScopedSyncSnapshot,
): BoardRecord {
  const now = new Date().toISOString();

  if (snapshot.scope === 'board') {
    const remoteBoard: BoardRecord = {
      id: snapshot.boardId,
      kind: 'personal',
      schemaVersion: CURRENT_SCHEMA_VERSION,
      profile: structuredClone(snapshot.profile),
      refinement: structuredClone(snapshot.refinement),
      ideas: structuredClone(snapshot.ideas),
      shortlist: structuredClone(snapshot.shortlist),
      notes: structuredClone(snapshot.notes),
      votes: structuredClone(snapshot.votes),
      replication: {
        optedIn: true,
        roomId: room.roomId,
        lastSyncedAt: now,
      },
      createdAt: localBoard?.createdAt ?? snapshot.updatedAt,
      updatedAt: snapshot.updatedAt,
    };

    if (!localBoard) {
      return remoteBoard;
    }
    return mergeBoardRecords(localBoard, remoteBoard);
  }

  // Shortlist-only scope: never overwrite or fabricate private profile/notes.
  const baseBoard: BoardRecord = localBoard
    ? structuredClone(localBoard)
    : {
        id: snapshot.boardId,
        kind: 'personal',
        schemaVersion: CURRENT_SCHEMA_VERSION,
        profile: createRedactedShortlistProfile(snapshot.boardId),
        refinement: {
          families: [],
          sustainableOnly: false,
          noShoppingNeeded: false,
          tweak: '',
        },
        ideas: [],
        shortlist: [],
        notes: {},
        votes: {},
        replication: {
          optedIn: true,
          roomId: room.roomId,
          lastSyncedAt: now,
        },
        createdAt: snapshot.updatedAt,
        updatedAt: snapshot.updatedAt,
      };

  const shortlistMap = new Map<string, BoardRecord['shortlist'][number]>();
  for (const entry of baseBoard.shortlist) {
    shortlistMap.set(entry.idea.id, structuredClone(entry));
  }
  for (const item of snapshot.shortlist) {
    const existing = shortlistMap.get(item.idea.id);
    const tombClock = room.starTombstones[item.idea.id];
    if (tombClock && tombClock.timestamp > item.savedAt) {
      continue;
    }
    if (!existing || item.savedAt >= existing.savedAt) {
      shortlistMap.set(item.idea.id, {
        idea: structuredClone(item.idea),
        personalNote: existing?.personalNote ?? '',
        savedAt: item.savedAt,
      });
    }
    if (!baseBoard.ideas.some((idea) => idea.id === item.idea.id)) {
      baseBoard.ideas.push(structuredClone(item.idea));
    }
  }

  const mergedVotes: Record<string, Record<string, VoteEntry>> = structuredClone(
    baseBoard.votes ?? {},
  );
  for (const [ideaId, remoteVoters] of Object.entries(snapshot.votes)) {
    const localVoters = (mergedVotes[ideaId] ??= {});
    for (const [voterId, rv] of Object.entries(remoteVoters)) {
      if (room.revokedDevices[voterId]) continue;
      const lv = localVoters[voterId];
      if (!lv || rv.updatedAt >= lv.updatedAt) {
        localVoters[voterId] = structuredClone(rv);
      }
    }
  }

  baseBoard.shortlist = Array.from(shortlistMap.values());
  baseBoard.votes = mergedVotes;
  baseBoard.replication = {
    optedIn: true,
    roomId: room.roomId,
    lastSyncedAt: now,
  };
  if (snapshot.updatedAt > baseBoard.updatedAt) {
    baseBoard.updatedAt = snapshot.updatedAt;
  }

  return baseBoard;
}

export function tallyVotes(board: BoardRecord, ideaId: string): VoteTally {
  const ideaVotes = board.votes[ideaId] ?? {};
  let upvotes = 0;
  let downvotes = 0;
  const voters: Record<string, VoteEntry['value']> = {};

  for (const [voterId, entry] of Object.entries(ideaVotes)) {
    voters[voterId] = entry.value;
    if (entry.value === 1) upvotes += 1;
    else if (entry.value === -1) downvotes += 1;
  }

  return {
    ideaId,
    upvotes,
    downvotes,
    score: upvotes - downvotes,
    voters,
  };
}
