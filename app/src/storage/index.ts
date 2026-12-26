/**
 * StorageAdapter Factory & Public Entry Point (B4 -> B8).
 * Tier 1: Local-first (Native SQLite under Tauri, IndexedDB on Web).
 * Tier 2: Local replication base wrapping Tier 1 for opted-in boards.
 * Tiers 3 & 4: Unused extension points (never deploy a DB on vm1, Code Manager, or a public host).
 */
import { IndexedDbStorageAdapter } from './indexeddb.ts';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_APP_ID,
  SAMPLE_BOARD_ID,
  migrateBoardRecord,
} from './migrations.ts';
import { ReplicationBaseAdapter } from './replication.ts';
import { SqliteStorageAdapter, isTauriAvailable, type NativeInvokeFn } from './sqlite.ts';
import type {
  BoardRecord,
  RecordMigrator,
  RecordValidator,
  StorageAdapter,
} from './types.ts';
import { isValidBoardRecord } from './validation.ts';

export * from './types.ts';
export * from './errors.ts';
export * from './migrations.ts';
export * from './validation.ts';
export { IndexedDbStorageAdapter, type IndexedDbAdapterOptions } from './indexeddb.ts';
export {
  SqliteStorageAdapter,
  isTauriAvailable,
  type NativeInvokeFn,
  type SqliteAdapterOptions,
} from './sqlite.ts';
export {
  ReplicationBaseAdapter,
  mergeBoardRecords,
  type ReplicationBaseOptions,
  type ReplicationBaseSnapshot,
} from './replication.ts';
export {
  BoardStore,
  createBoardStore,
  createSampleAuntBoard,
  type BoardListListener,
  type BoardListener,
  type StorageErrorListener,
} from './board-store.ts';

export type LocalBackendChoice = 'auto' | 'sqlite' | 'indexeddb';

export type AdapterOptions<T = Record<string, unknown>> =
  | {
      tier: 1;
      appId?: string;
      backend?: LocalBackendChoice;
      dbName?: string;
      idbFactory?: IDBFactory;
      invoke?: NativeInvokeFn;
      migrateRecord?: RecordMigrator<T>;
      validateRecord?: RecordValidator<T>;
    }
  | {
      tier: 2;
      appId?: string;
      base?: StorageAdapter<T>;
      backend?: LocalBackendChoice;
      dbName?: string;
      idbFactory?: IDBFactory;
      invoke?: NativeInvokeFn;
      optedInBoards?: Iterable<string>;
      migrateRecord?: RecordMigrator<T>;
      validateRecord?: RecordValidator<T>;
    }
  | {
      tier: 3 | 4;
      appId?: string;
    };

export function createStorageAdapter<T = Record<string, unknown>>(
  opts: AdapterOptions<T>,
): StorageAdapter<T> {
  const appId = opts.appId ?? DEFAULT_APP_ID;

  if (opts.tier === 1) {
    const choice = opts.backend ?? 'auto';
    const useSqlite =
      choice === 'sqlite' || (choice === 'auto' && (Boolean(opts.invoke) || isTauriAvailable()));

    if (useSqlite) {
      return new SqliteStorageAdapter<T>({
        appId,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        migrateRecord: opts.migrateRecord,
        validateRecord: opts.validateRecord,
        invoke: opts.invoke,
      });
    }

    return new IndexedDbStorageAdapter<T>({
      appId,
      dbName: opts.dbName,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      migrateRecord: opts.migrateRecord,
      validateRecord: opts.validateRecord,
      idbFactory: opts.idbFactory,
    });
  }

  if (opts.tier === 2) {
    const base =
      opts.base ??
      createStorageAdapter<T>({
        tier: 1,
        appId,
        backend: opts.backend,
        dbName: opts.dbName,
        idbFactory: opts.idbFactory,
        invoke: opts.invoke,
        migrateRecord: opts.migrateRecord,
        validateRecord: opts.validateRecord,
      });

    return new ReplicationBaseAdapter<T>({
      base,
      appId,
      optedInBoards: opts.optedInBoards,
    });
  }

  throw new Error(
    'Tiers 3 and 4 remain unused extension points; never deploy a database on vm1, Code Manager, or a public host.',
  );
}

export function createBoardStorageAdapter(
  opts?: Omit<Extract<AdapterOptions<BoardRecord>, { tier: 1 }>, 'tier' | 'migrateRecord' | 'validateRecord'>,
): StorageAdapter<BoardRecord> {
  return createStorageAdapter<BoardRecord>({
    ...opts,
    tier: 1,
    migrateRecord: migrateBoardRecord,
    validateRecord: isValidBoardRecord,
  });
}

export { SAMPLE_BOARD_ID };
