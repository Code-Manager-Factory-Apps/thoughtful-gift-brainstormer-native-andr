/**
 * Schema migrations for stored gift boards.
 * Preserves drafts, shortlist snapshots, notes, and votes across schema upgrades.
 */
import type { GiftIdea, PersonProfile, Refinement, ShortlistEntry } from '../contracts.ts';
import { StorageError } from './errors.ts';
import type { BoardKind, BoardRecord, BoardReplicationMeta, VoteEntry, VoteValue } from './types.ts';

export const CURRENT_SCHEMA_VERSION = 2;
export const SAMPLE_BOARD_ID = 'sample-aunt-birds';
export const DEFAULT_APP_ID = 'kindred-gift-brainstormer';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultRefinement(maximumBudgetPence = 6000): Refinement {
  return {
    maximumPricePence: maximumBudgetPence,
    families: [],
    sustainableOnly: false,
    noShoppingNeeded: false,
    tweak: '',
  };
}

function normalizeProfile(raw: unknown, fallbackId: string): PersonProfile {
  if (!isPlainObject(raw)) {
    throw new StorageError('MIGRATION_FAILED', 'Saved board profile is corrupted and cannot be upgraded.');
  }
  const asString = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
  const asStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : [];
  const budget =
    typeof raw.maximumBudgetPence === 'number' && Number.isFinite(raw.maximumBudgetPence) && raw.maximumBudgetPence >= 0
      ? Math.round(raw.maximumBudgetPence)
      : 6000;

  return {
    id: asString(raw.id, fallbackId) || fallbackId,
    description: asString(raw.description),
    relationship: asString(raw.relationship),
    interests: asStringArray(raw.interests),
    traits: asStringArray(raw.traits),
    lifeEvents: asStringArray(raw.lifeEvents),
    memory: asString(raw.memory),
    exclusions: asStringArray(raw.exclusions),
    occasion: asString(raw.occasion),
    maximumBudgetPence: budget,
  };
}

function normalizeRefinement(raw: unknown, fallbackMaxPence: number): Refinement {
  if (!isPlainObject(raw)) return defaultRefinement(fallbackMaxPence);
  const families = Array.isArray(raw.families)
    ? raw.families.filter(
        (f): f is Refinement['families'][number] =>
          f === 'practical' || f === 'experience' || f === 'handmade' || f === 'sentimental' || f === 'next-step',
      )
    : [];

  return {
    minimumPricePence:
      typeof raw.minimumPricePence === 'number' && Number.isFinite(raw.minimumPricePence)
        ? Math.round(raw.minimumPricePence)
        : undefined,
    maximumPricePence:
      typeof raw.maximumPricePence === 'number' && Number.isFinite(raw.maximumPricePence)
        ? Math.round(raw.maximumPricePence)
        : fallbackMaxPence,
    families,
    sustainableOnly: Boolean(raw.sustainableOnly),
    noShoppingNeeded: Boolean(raw.noShoppingNeeded),
    tweak: typeof raw.tweak === 'string' ? raw.tweak : '',
  };
}

function normalizeShortlist(
  raw: unknown,
  votesAcc: Record<string, Record<string, VoteEntry>>,
): ShortlistEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ShortlistEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !isPlainObject(item.idea) || typeof item.idea.id !== 'string') {
      continue;
    }
    const idea = structuredClone(item.idea) as unknown as GiftIdea;
    const savedAt = typeof item.savedAt === 'string' ? item.savedAt : new Date().toISOString();
    const personalNote = typeof item.personalNote === 'string' ? item.personalNote : '';

    // Preserve any legacy per-shortlist-item votes during v1 -> v2 upgrade.
    if (isPlainObject(item.votes)) {
      const target = (votesAcc[idea.id] ??= {});
      for (const [voterId, val] of Object.entries(item.votes)) {
        if (val === 1 || val === -1 || val === 0) {
          target[voterId] = { ideaId: idea.id, voterId, value: val, updatedAt: savedAt };
        } else if (isPlainObject(val) && (val.value === 1 || val.value === -1 || val.value === 0)) {
          target[voterId] = {
            ideaId: idea.id,
            voterId,
            value: val.value as VoteValue,
            updatedAt: typeof val.updatedAt === 'string' ? val.updatedAt : savedAt,
          };
        }
      }
    }

    entries.push({ idea, personalNote, savedAt });
  }
  return entries;
}

function normalizeVotes(raw: unknown): Record<string, Record<string, VoteEntry>> {
  const out: Record<string, Record<string, VoteEntry>> = {};
  if (!isPlainObject(raw)) return out;
  for (const [ideaId, voters] of Object.entries(raw)) {
    if (!isPlainObject(voters)) continue;
    const voterMap: Record<string, VoteEntry> = {};
    for (const [voterId, entry] of Object.entries(voters)) {
      if (entry === 1 || entry === -1 || entry === 0) {
        voterMap[voterId] = {
          ideaId,
          voterId,
          value: entry,
          updatedAt: new Date(0).toISOString(),
        };
      } else if (
        isPlainObject(entry) &&
        (entry.value === 1 || entry.value === -1 || entry.value === 0)
      ) {
        voterMap[voterId] = {
          ideaId: typeof entry.ideaId === 'string' ? entry.ideaId : ideaId,
          voterId: typeof entry.voterId === 'string' ? entry.voterId : voterId,
          value: entry.value as VoteValue,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
        };
      }
    }
    if (Object.keys(voterMap).length > 0) out[ideaId] = voterMap;
  }
  return out;
}

function normalizeNotes(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function normalizeReplication(raw: unknown): BoardReplicationMeta {
  if (!isPlainObject(raw)) return { optedIn: false };
  return {
    optedIn: Boolean(raw.optedIn),
    roomId: typeof raw.roomId === 'string' ? raw.roomId : undefined,
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : undefined,
  };
}

/**
 * Upgrades any v1 or v2 board payload to the current BoardRecord schema.
 * Preserves drafts (profile/refinement/ideas), shortlist snapshots, notes, and votes.
 */
export function migrateBoardRecord(raw: unknown, fromVersion?: number): BoardRecord {
  if (!isPlainObject(raw)) {
    throw new StorageError('MIGRATION_FAILED', 'Saved board data is not a valid object.');
  }

  const detectedVersion =
    typeof raw.schemaVersion === 'number' && Number.isInteger(raw.schemaVersion)
      ? raw.schemaVersion
      : (fromVersion ?? 1);

  if (detectedVersion > CURRENT_SCHEMA_VERSION) {
    throw new StorageError(
      'MIGRATION_FAILED',
      'This board was created by a newer version of the app and cannot be opened here.',
      { recoverable: true },
    );
  }

  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : '';
  const profile = normalizeProfile(raw.profile, id || 'board-1');
  const resolvedId = id || profile.id;
  const kind: BoardKind =
    raw.kind === 'sample' || resolvedId === SAMPLE_BOARD_ID ? 'sample' : 'personal';

  const now = new Date().toISOString();
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : now;
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : updatedAt;

  const votes = normalizeVotes(raw.votes);
  const shortlist = normalizeShortlist(raw.shortlist, votes);
  const notes = normalizeNotes(raw.notes);
  const ideas = Array.isArray(raw.ideas) ? (structuredClone(raw.ideas) as GiftIdea[]) : [];

  return {
    id: resolvedId,
    kind,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    profile,
    refinement: normalizeRefinement(raw.refinement, profile.maximumBudgetPence),
    ideas,
    shortlist,
    notes,
    votes,
    replication: normalizeReplication(raw.replication),
    createdAt,
    updatedAt,
  };
}
