/**
 * Tier 2 Local Replication Base (B4 -> B8 boundary).
 * Wraps a Tier 1 StorageAdapter for opted-in boards only.
 * Never deploys or connects to any central database; provides deterministic local merge primitives for P2P sync.
 */
import { StorageError } from './errors.ts';
import { CURRENT_SCHEMA_VERSION, DEFAULT_APP_ID, SAMPLE_BOARD_ID } from './migrations.ts';
import type {
  BoardRecord,
  ChangeListener,
  PortableBundle,
  StorageAdapter,
  StoredRecord,
  VoteEntry,
} from './types.ts';
import { isValidIsoTimestamp, isValidRecordId, validatePortableBundle } from './validation.ts';

export interface ReplicationBaseOptions<T> {
  base: StorageAdapter<T>;
  appId?: string;
  optedInBoards?: Iterable<string>;
}

export interface ReplicationBaseSnapshot<T> {
  boardId: string;
  record: StoredRecord<T> | null;
  updatedAt: string | null;
}

function isBoardRecordLike(value: unknown): value is BoardRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'profile' in value &&
    'shortlist' in value &&
    'votes' in value &&
    'notes' in value
  );
}

/**
 * Deterministic merge for two BoardRecords:
 * - Profile/refinement/ideas follow the newer `updatedAt` (tie-break by lexicographical JSON).
 * - Notes merge per key (newer board wins on conflicting keys).
 * - Votes merge per (ideaId, voterId) by each VoteEntry's `updatedAt`.
 * - Shortlist preserves union of starred items, keeping newer `savedAt`/`personalNote`.
 */
export function mergeBoardRecords(local: BoardRecord, remote: BoardRecord): BoardRecord {
  const remoteIsNewer = remote.updatedAt >= local.updatedAt;
  const primary = remoteIsNewer ? remote : local;
  const secondary = remoteIsNewer ? local : remote;

  const mergedNotes: Record<string, string> = {
    ...secondary.notes,
    ...primary.notes,
  };

  const mergedVotes: Record<string, Record<string, VoteEntry>> = {};
  const allIdeaIds = new Set([
    ...Object.keys(local.votes ?? {}),
    ...Object.keys(remote.votes ?? {}),
  ]);

  for (const ideaId of allIdeaIds) {
    const localVoters = local.votes?.[ideaId] ?? {};
    const remoteVoters = remote.votes?.[ideaId] ?? {};
    const voters = new Set([...Object.keys(localVoters), ...Object.keys(remoteVoters)]);
    const mergedForIdea: Record<string, VoteEntry> = {};

    for (const voterId of voters) {
      const lv = localVoters[voterId];
      const rv = remoteVoters[voterId];
      if (!lv) {
        mergedForIdea[voterId] = structuredClone(rv);
      } else if (!rv) {
        mergedForIdea[voterId] = structuredClone(lv);
      } else {
        mergedForIdea[voterId] = structuredClone(rv.updatedAt >= lv.updatedAt ? rv : lv);
      }
    }
    if (Object.keys(mergedForIdea).length > 0) {
      mergedVotes[ideaId] = mergedForIdea;
    }
  }

  const shortlistMap = new Map<string, BoardRecord['shortlist'][number]>();
  for (const entry of secondary.shortlist) {
    shortlistMap.set(entry.idea.id, structuredClone(entry));
  }
  for (const entry of primary.shortlist) {
    const existing = shortlistMap.get(entry.idea.id);
    if (!existing || entry.savedAt >= existing.savedAt) {
      shortlistMap.set(entry.idea.id, structuredClone(entry));
    }
  }

  const latestUpdatedAt =
    remote.updatedAt >= local.updatedAt ? remote.updatedAt : local.updatedAt;

  return {
    ...structuredClone(primary),
    notes: mergedNotes,
    votes: mergedVotes,
    shortlist: Array.from(shortlistMap.values()),
    updatedAt: latestUpdatedAt,
    replication: {
      ...primary.replication,
      optedIn: local.replication.optedIn || remote.replication.optedIn,
      lastSyncedAt: new Date().toISOString(),
    },
  };
}

export class ReplicationBaseAdapter<T = Record<string, unknown>> implements StorageAdapter<T> {
  readonly tier = 2 as const;
  private readonly base: StorageAdapter<T>;
  private readonly appId: string;
  private readonly optedIn = new Set<string>();

  constructor(options: ReplicationBaseOptions<T>) {
    this.base = options.base;
    this.appId = options.appId ?? DEFAULT_APP_ID;
    if (options.optedInBoards) {
      for (const id of options.optedInBoards) {
        if (id !== SAMPLE_BOARD_ID) this.optedIn.add(id);
      }
    }
  }

  optInBoard(boardId: string): void {
    if (boardId === SAMPLE_BOARD_ID) {
      throw new StorageError(
        'REPLICATION_UNAUTHORIZED',
        'The sample board stays local and cannot be shared.',
      );
    }
    this.optedIn.add(boardId);
  }

  optOutBoard(boardId: string): void {
    this.optedIn.delete(boardId);
  }

  isOptedIn(boardId: string): boolean {
    return this.optedIn.has(boardId);
  }

  listOptedInBoards(): string[] {
    return Array.from(this.optedIn).sort();
  }

  private assertAuthorized(boardId: string): void {
    if (!this.optedIn.has(boardId)) {
      throw new StorageError(
        'REPLICATION_UNAUTHORIZED',
        `Board "${boardId}" is not opted into peer replication.`,
      );
    }
  }

  async list(): Promise<StoredRecord<T>[]> {
    return this.base.list();
  }

  async get(id: string): Promise<StoredRecord<T> | null> {
    return this.base.get(id);
  }

  async upsert(id: string, data: T): Promise<StoredRecord<T>> {
    return this.base.upsert(id, data);
  }

  async remove(id: string): Promise<boolean> {
    this.optedIn.delete(id);
    return this.base.remove(id);
  }

  subscribe(listener: ChangeListener<T>): () => void {
    return this.base.subscribe(listener);
  }

  async exportBundle(): Promise<PortableBundle<T>> {
    return this.base.exportBundle();
  }

  async importBundle(bundle: PortableBundle<T>, mode?: 'merge' | 'replace'): Promise<number> {
    return this.base.importBundle(bundle, mode);
  }

  async getReplicationBase(boardId: string): Promise<ReplicationBaseSnapshot<T>> {
    this.assertAuthorized(boardId);
    const record = await this.base.get(boardId);
    return {
      boardId,
      record,
      updatedAt: record?.updatedAt ?? null,
    };
  }

  async exportBoardBundle(boardId: string): Promise<PortableBundle<T>> {
    this.assertAuthorized(boardId);
    const record = await this.base.get(boardId);
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      appId: this.appId,
      exportedAt: new Date().toISOString(),
      records: record ? [record] : [],
    };
  }

  async applyRemoteBoardUpdate(
    boardId: string,
    remoteRecord: StoredRecord<T>,
  ): Promise<StoredRecord<T>> {
    this.assertAuthorized(boardId);
    if (!isValidRecordId(remoteRecord.id) || remoteRecord.id !== boardId) {
      throw new StorageError(
        'REPLICATION_UNAUTHORIZED',
        'Remote update does not match the authorized board scope.',
      );
    }
    if (!isValidIsoTimestamp(remoteRecord.updatedAt)) {
      throw new StorageError('INVALID_BUNDLE', 'Remote update has an invalid timestamp.');
    }

    const local = await this.base.get(boardId);
    if (!local) {
      return this.base.upsert(boardId, remoteRecord.data);
    }

    if (isBoardRecordLike(local.data) && isBoardRecordLike(remoteRecord.data)) {
      const merged = mergeBoardRecords(local.data, remoteRecord.data);
      return this.base.upsert(boardId, merged as unknown as T);
    }

    if (remoteRecord.updatedAt >= local.updatedAt) {
      return this.base.upsert(boardId, remoteRecord.data);
    }
    return local;
  }

  async mergeRemoteBundle(boardId: string, bundle: PortableBundle<T>): Promise<number> {
    this.assertAuthorized(boardId);
    const validated = validatePortableBundle<T>(bundle, {
      expectedAppId: this.appId,
      maxSchemaVersion: CURRENT_SCHEMA_VERSION,
    });

    for (const rec of validated.records) {
      if (rec.id !== boardId) {
        throw new StorageError(
          'REPLICATION_UNAUTHORIZED',
          `Remote bundle contains unauthorized board "${rec.id}".`,
        );
      }
    }

    let applied = 0;
    for (const rec of validated.records) {
      await this.applyRemoteBoardUpdate(boardId, rec);
      applied += 1;
    }
    return applied;
  }
}
