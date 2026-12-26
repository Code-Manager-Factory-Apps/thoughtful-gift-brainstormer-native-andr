/**
 * Storage test suite: runs the same CRUD, subscribe, unsubscribe, merge, replace,
 * migration, atomic rejection, and restart suite against both IndexedDB and SQLite backends,
 * plus BoardStore actions, recoverable save failures, and Tier 2 replication base.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import type { GiftIdea, PersonProfile } from '../src/contracts.ts';
import {
  BoardStore,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_APP_ID,
  IndexedDbStorageAdapter,
  ReplicationBaseAdapter,
  SAMPLE_BOARD_ID,
  SqliteStorageAdapter,
  StorageError,
  createBoardStore,
  createStorageAdapter,
  migrateBoardRecord,
  type BoardRecord,
  type NativeInvokeFn,
  type PortableBundle,
  type StorageAdapter,
  type StoredRecord,
} from '../src/storage/index.ts';
import { isValidBoardRecord } from '../src/storage/validation.ts';

// ---------------------------------------------------------------------------
// Test harness 1: Persistent in-memory IDBFactory shim (supports close + reopen)
// ---------------------------------------------------------------------------
class MemoryIdbFactory {
  private readonly databases = new Map<
    string,
    { version: number; stores: Map<string, Map<string, unknown>> }
  >();

  open(name: string, version = 1): IDBOpenDBRequest {
    const existing = this.databases.get(name);
    const oldVersion = existing ? existing.version : 0;
    const dbState = existing ?? {
      version: 0,
      stores: new Map<string, Map<string, unknown>>(),
    };
    this.databases.set(name, dbState);

    const makeObjectStore = (storeName: string): IDBObjectStore => {
      if (!dbState.stores.has(storeName)) {
        dbState.stores.set(storeName, new Map());
      }
      const map = dbState.stores.get(storeName)!;

      const wrapReq = <T>(fn: () => T): IDBRequest<T> => {
        const req = {
          result: undefined as unknown as T,
          error: null,
          onsuccess: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
        } as unknown as IDBRequest<T>;
        queueMicrotask(() => {
          try {
            (req as { result: T }).result = fn();
            req.onsuccess?.(new Event('success'));
          } catch (err) {
            (req as { error: DOMException | null }).error = err as DOMException;
            req.onerror?.(new Event('error'));
          }
        });
        return req;
      };

      return {
        createIndex: () => ({} as IDBIndex),
        getAll: () => wrapReq(() => Array.from(map.values()).map((v) => structuredClone(v))),
        get: (key: IDBValidKey) => wrapReq(() => structuredClone(map.get(String(key)))),
        put: (val: Record<string, unknown>) =>
          wrapReq(() => {
            const k = String(val.id ?? val.key);
            map.set(k, structuredClone(val));
            return k;
          }),
        delete: (key: IDBValidKey) =>
          wrapReq(() => {
            map.delete(String(key));
            return undefined;
          }),
        clear: () =>
          wrapReq(() => {
            map.clear();
            return undefined;
          }),
        openCursor: () => {
          const entries = Array.from(map.entries());
          let idx = 0;
          const req = {
            result: null as IDBCursorWithValue | null,
            error: null,
            onsuccess: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
          } as unknown as IDBRequest<IDBCursorWithValue | null>;

          const emitNext = (): void => {
            queueMicrotask(() => {
              if (idx >= entries.length) {
                (req as { result: IDBCursorWithValue | null }).result = null;
                req.onsuccess?.(new Event('success'));
                return;
              }
              const [k, v] = entries[idx++];
              (req as { result: IDBCursorWithValue }).result = {
                value: structuredClone(v),
                update: (nextVal: unknown) => {
                  map.set(k, structuredClone(nextVal));
                  return wrapReq(() => k);
                },
                continue: () => emitNext(),
              } as unknown as IDBCursorWithValue;
              req.onsuccess?.(new Event('success'));
            });
          };
          emitNext();
          return req;
        },
      } as unknown as IDBObjectStore;
    };

    const objectStoreNames = {
      contains: (storeName: string) => dbState.stores.has(storeName),
    } as unknown as DOMStringList;

    const createTx = (): IDBTransaction => {
      const tx = {
        oncomplete: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onabort: null as ((ev: Event) => void) | null,
        objectStore: (storeName: string) => makeObjectStore(storeName),
      } as unknown as IDBTransaction;
      queueMicrotask(() => {
        setTimeout(() => tx.oncomplete?.(new Event('complete')), 0);
      });
      return tx;
    };

    const db = {
      objectStoreNames,
      createObjectStore: (storeName: string) => makeObjectStore(storeName),
      transaction: () => createTx(),
      close: () => undefined,
      onversionchange: null,
    } as unknown as IDBDatabase;

    const openReq = {
      result: db,
      transaction: null as IDBTransaction | null,
      error: null,
      onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    } as unknown as IDBOpenDBRequest;

    queueMicrotask(() => {
      if (oldVersion < version) {
        dbState.version = version;
        const upgradeTx = createTx();
        (openReq as { transaction: IDBTransaction }).transaction = upgradeTx;
        openReq.onupgradeneeded?.({ oldVersion, newVersion: version } as IDBVersionChangeEvent);
      }
      setTimeout(() => {
        openReq.onsuccess?.(new Event('success'));
      }, 0);
    });

    return openReq;
  }
}

// ---------------------------------------------------------------------------
// Test harness 2: Real node:sqlite command bridge (bound parameters + file DB)
// ---------------------------------------------------------------------------
function createNodeSqliteHarness(dbFilePath: string): {
  invoke: NativeInvokeFn;
  close: () => void;
  seedRawV1: (appId: string, id: string, updatedAt: string, data: unknown) => void;
} {
  let db = new DatabaseSync(dbFilePath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
  `);

  const invoke: NativeInvokeFn = async <R>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<R> => {
    switch (command) {
      case 'storage_list': {
        const rows = db
          .prepare(
            'SELECT id, updated_at, data_json FROM records WHERE app_id = ? ORDER BY updated_at DESC, id ASC',
          )
          .all(String(args.appId)) as Array<{
          id: string;
          updated_at: string;
          data_json: string;
        }>;
        return rows.map((r) => ({
          id: r.id,
          updatedAt: r.updated_at,
          data: JSON.parse(r.data_json),
        })) as R;
      }
      case 'storage_get': {
        const row = db
          .prepare('SELECT id, updated_at, data_json FROM records WHERE app_id = ? AND id = ?')
          .get(String(args.appId), String(args.id)) as
          | { id: string; updated_at: string; data_json: string }
          | undefined;
        return (row
          ? { id: row.id, updatedAt: row.updated_at, data: JSON.parse(row.data_json) }
          : null) as R;
      }
      case 'storage_upsert': {
        const appId = String(args.appId);
        const id = String(args.id);
        const updatedAt = String(args.updatedAt);
        const schemaVersion = Number(args.schemaVersion ?? CURRENT_SCHEMA_VERSION);
        const dataJson = JSON.stringify(args.data);
        db.prepare(
          `INSERT INTO records (id, app_id, schema_version, updated_at, data_json)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             app_id = excluded.app_id,
             schema_version = excluded.schema_version,
             updated_at = excluded.updated_at,
             data_json = excluded.data_json`,
        ).run(id, appId, schemaVersion, updatedAt, dataJson);
        return { id, updatedAt, data: structuredClone(args.data) } as R;
      }
      case 'storage_remove': {
        const info = db
          .prepare('DELETE FROM records WHERE app_id = ? AND id = ?')
          .run(String(args.appId), String(args.id));
        return (Number(info.changes) > 0) as R;
      }
      case 'storage_export_bundle': {
        const records = await invoke<StoredRecord<unknown>[]>('storage_list', {
          appId: args.appId,
        });
        return {
          schemaVersion: Number(args.schemaVersion ?? CURRENT_SCHEMA_VERSION),
          appId: String(args.appId),
          exportedAt: new Date().toISOString(),
          records,
        } as R;
      }
      case 'storage_import_bundle': {
        const appId = String(args.appId);
        const bundle = args.bundle as PortableBundle<unknown>;
        const mode = String(args.mode ?? 'merge');
        const schemaVersion = Number(args.schemaVersion ?? CURRENT_SCHEMA_VERSION);
        db.exec('BEGIN IMMEDIATE');
        try {
          if (mode === 'replace') {
            db.prepare('DELETE FROM records WHERE app_id = ?').run(appId);
          }
          let applied = 0;
          const upsertStmt = db.prepare(
            `INSERT INTO records (id, app_id, schema_version, updated_at, data_json)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               app_id = excluded.app_id,
               schema_version = excluded.schema_version,
               updated_at = excluded.updated_at,
               data_json = excluded.data_json`,
          );
          const getStmt = db.prepare(
            'SELECT updated_at FROM records WHERE app_id = ? AND id = ?',
          );
          for (const rec of bundle.records) {
            const prev =
              mode === 'replace'
                ? undefined
                : (getStmt.get(appId, rec.id) as { updated_at: string } | undefined);
            if (!prev || rec.updatedAt >= prev.updated_at) {
              upsertStmt.run(
                rec.id,
                appId,
                schemaVersion,
                rec.updatedAt,
                JSON.stringify(rec.data),
              );
              applied += 1;
            }
          }
          db.exec('COMMIT');
          return applied as R;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  };

  return {
    invoke,
    close: () => db.close(),
    seedRawV1: (appId: string, id: string, updatedAt: string, data: unknown) => {
      db.prepare(
        'INSERT INTO records (id, app_id, schema_version, updated_at, data_json) VALUES (?, ?, 1, ?, ?)',
      ).run(id, appId, updatedAt, JSON.stringify(data));
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function makeProfile(id: string, description = 'A hiker who just became a new dad'): PersonProfile {
  return {
    id,
    description,
    relationship: 'Friend',
    interests: ['hiking', 'coffee'],
    traits: ['outdoorsy', 'practical'],
    lifeEvents: ['new baby'],
    memory: 'Getting lost by the red bridge on our Lake District walk.',
    exclusions: ['generic mugs'],
    occasion: 'New baby',
    maximumBudgetPence: 6000,
  };
}

function makeBoard(id: string, description?: string): BoardRecord {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'personal',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    profile: makeProfile(id, description),
    refinement: {
      maximumPricePence: 6000,
      families: [],
      sustainableOnly: false,
      noShoppingNeeded: false,
      tweak: '',
    },
    ideas: [],
    shortlist: [],
    notes: {},
    votes: {},
    replication: { optedIn: false },
    createdAt: now,
    updatedAt: now,
  };
}

function makeIdea(id: string, title = 'Trail-ready baby carrier'): GiftIdea {
  return {
    id,
    conceptId: `concept-${id}`,
    title,
    family: 'next-step',
    matchedCues: ['hiking', 'new baby'],
    reason: 'Keeps weekend trail mornings part of family life.',
    minimumPricePence: 3500,
    maximumPricePence: 5800,
    sustainabilityBasis: 'Repairable webbing and recycled ripstop',
    diyEligible: false,
    scoreExplanations: ['Combines hiking and new-baby cues within £60'],
  };
}

// ---------------------------------------------------------------------------
// Shared backend contract suite (runs identically on IndexedDB & SQLite)
// ---------------------------------------------------------------------------
interface BackendHarness {
  name: string;
  createAdapter: () => Promise<{
    adapter: StorageAdapter<BoardRecord>;
    reopen: () => Promise<StorageAdapter<BoardRecord>>;
    cleanup: () => Promise<void>;
  }>;
}

const backends: BackendHarness[] = [
  {
    name: 'IndexedDB',
    createAdapter: async () => {
      const idbFactory = new MemoryIdbFactory() as unknown as IDBFactory;
      const make = () =>
        new IndexedDbStorageAdapter<BoardRecord>({
          appId: DEFAULT_APP_ID,
          dbName: 'test-kindred-idb',
          idbFactory,
          migrateRecord: migrateBoardRecord,
          validateRecord: isValidBoardRecord,
        });
      let current = make();
      return {
        adapter: current,
        reopen: async () => {
          await current.close();
          current = make();
          return current;
        },
        cleanup: async () => {
          await current.close();
        },
      };
    },
  },
  {
    name: 'SQLite',
    createAdapter: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kindred-sqlite-'));
      const dbPath = join(dir, 'kindred.db');
      let harness = createNodeSqliteHarness(dbPath);
      const make = () =>
        new SqliteStorageAdapter<BoardRecord>({
          appId: DEFAULT_APP_ID,
          invoke: harness.invoke,
          migrateRecord: migrateBoardRecord,
          validateRecord: isValidBoardRecord,
        });
      return {
        adapter: make(),
        reopen: async () => {
          harness.close();
          harness = createNodeSqliteHarness(dbPath);
          return make();
        },
        cleanup: async () => {
          harness.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

for (const backend of backends) {
  describe(`StorageAdapter contract (${backend.name})`, () => {
    it('supports CRUD, SQL-safe IDs, subscribe, unsubscribe, merge, replace, atomic reject, and restart', async () => {
      const ctx = await backend.createAdapter();
      try {
        const adapter = ctx.adapter;

        // 1. CRUD
        const nastyId = "board-1'; DROP TABLE records; --";
        const b1 = makeBoard(nastyId, 'Hiker who became a new dad');
        const b2 = makeBoard('board-2', 'Pottery enthusiast');

        await adapter.upsert(b1.id, b1);
        await new Promise((r) => setTimeout(r, 5));
        await adapter.upsert(b2.id, b2);

        const got = await adapter.get(nastyId);
        assert.ok(got);
        assert.equal(got.data.profile.description, 'Hiker who became a new dad');

        const listed = await adapter.list();
        assert.equal(listed.length, 2);
        assert.equal(listed[0].id, 'board-2');

        // 2. Subscribe & Unsubscribe
        const events: number[] = [];
        const unsubscribe = adapter.subscribe((records) => {
          events.push(records.length);
        });
        await adapter.upsert('board-3', makeBoard('board-3', 'Jazz pianist'));
        assert.deepEqual(events, [3]);

        unsubscribe();
        await adapter.upsert('board-4', makeBoard('board-4', 'Baker'));
        assert.deepEqual(events, [3]);

        assert.equal(await adapter.remove('board-4'), true);
        assert.equal(await adapter.remove('missing-id'), false);

        // 3. Export & Import (merge vs replace)
        const exported = await adapter.exportBundle();
        assert.equal(exported.schemaVersion, CURRENT_SCHEMA_VERSION);
        assert.equal(exported.records.length, 3);

        // Merge with an older timestamp should NOT overwrite newer local record,
        // while a new record IS added.
        const olderB2: StoredRecord<BoardRecord> = {
          id: 'board-2',
          updatedAt: '2020-01-01T00:00:00.000Z',
          data: makeBoard('board-2', 'Stale overwritten description'),
        };
        const newB5: StoredRecord<BoardRecord> = {
          id: 'board-5',
          updatedAt: new Date().toISOString(),
          data: makeBoard('board-5', 'Astronomer'),
        };
        const mergedCount = await adapter.importBundle(
          {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            appId: DEFAULT_APP_ID,
            exportedAt: new Date().toISOString(),
            records: [olderB2, newB5],
          },
          'merge',
        );
        assert.equal(mergedCount, 1);
        assert.equal((await adapter.get('board-2'))?.data.profile.description, 'Pottery enthusiast');
        assert.equal((await adapter.get('board-5'))?.data.profile.description, 'Astronomer');

        // 4. Atomic rejection of invalid bundle (even in replace mode)
        await assert.rejects(
          () =>
            adapter.importBundle(
              {
                schemaVersion: CURRENT_SCHEMA_VERSION,
                appId: DEFAULT_APP_ID,
                exportedAt: new Date().toISOString(),
                records: [
                  {
                    id: 'dup',
                    updatedAt: new Date().toISOString(),
                    data: makeBoard('dup'),
                  },
                  {
                    id: 'dup',
                    updatedAt: new Date().toISOString(),
                    data: makeBoard('dup'),
                  },
                ],
              },
              'replace',
            ),
          (err: unknown) => err instanceof StorageError && err.code === 'INVALID_BUNDLE',
        );
        // Existing 4 records must remain untouched
        assert.equal((await adapter.list()).length, 4);

        // 5. Replace mode with valid bundle
        const replacedCount = await adapter.importBundle(
          {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            appId: DEFAULT_APP_ID,
            exportedAt: new Date().toISOString(),
            records: [newB5],
          },
          'replace',
        );
        assert.equal(replacedCount, 1);
        assert.equal((await adapter.list()).length, 1);

        // 6. Restart persistence (close and reopen)
        const reopened = await ctx.reopen();
        const afterRestart = await reopened.list();
        assert.equal(afterRestart.length, 1);
        assert.equal(afterRestart[0].id, 'board-5');
        assert.equal(afterRestart[0].data.profile.description, 'Astronomer');
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Schema migration v1 -> v2 preserving drafts, shortlist snapshots, notes, votes
// ---------------------------------------------------------------------------
describe('Schema migrations (v1 -> v2)', () => {
  it('preserves drafts, shortlist snapshots, notes, and votes across upgrade on SQLite and IndexedDB', async () => {
    const legacyV1Payload = {
      profile: makeProfile('legacy-1', 'Hiker who became a new dad'),
      refinement: {
        maximumPricePence: 6000,
        families: ['next-step'],
        sustainableOnly: true,
        noShoppingNeeded: false,
        tweak: 'more outdoors',
      },
      ideas: [makeIdea('idea-1')],
      shortlist: [
        {
          idea: makeIdea('idea-1'),
          personalNote: 'Check harness sizing',
          savedAt: '2026-06-01T10:00:00.000Z',
          votes: {
            sam: { value: 1, updatedAt: '2026-06-01T11:00:00.000Z' },
          },
        },
      ],
      notes: {
        group: 'Everyone chip in £15',
      },
      votes: {
        'idea-1': {
          maya: {
            ideaId: 'idea-1',
            voterId: 'maya',
            value: 1,
            updatedAt: '2026-06-01T12:00:00.000Z',
          },
        },
      },
      updatedAt: '2026-06-01T12:00:00.000Z',
    };

    // SQLite seeded with raw v1 row
    const dir = mkdtempSync(join(tmpdir(), 'kindred-mig-'));
    const sqliteHarness = createNodeSqliteHarness(join(dir, 'mig.db'));
    sqliteHarness.seedRawV1(
      DEFAULT_APP_ID,
      'legacy-1',
      '2026-06-01T12:00:00.000Z',
      legacyV1Payload,
    );
    const sqliteAdapter = new SqliteStorageAdapter<BoardRecord>({
      appId: DEFAULT_APP_ID,
      invoke: sqliteHarness.invoke,
      migrateRecord: migrateBoardRecord,
      validateRecord: isValidBoardRecord,
    });

    try {
      const upgraded = await sqliteAdapter.get('legacy-1');
      assert.ok(upgraded);
      assert.equal(upgraded.data.schemaVersion, CURRENT_SCHEMA_VERSION);
      assert.equal(upgraded.data.kind, 'personal');
      assert.equal(upgraded.data.profile.description, 'Hiker who became a new dad');
      assert.equal(upgraded.data.shortlist[0].idea.title, 'Trail-ready baby carrier');
      assert.equal(upgraded.data.shortlist[0].personalNote, 'Check harness sizing');
      assert.equal(upgraded.data.notes.group, 'Everyone chip in £15');
      assert.equal(upgraded.data.votes['idea-1'].maya.value, 1);
      assert.equal(upgraded.data.votes['idea-1'].sam.value, 1);
    } finally {
      sqliteHarness.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // IndexedDB importing a v1 PortableBundle
    const idbFactory = new MemoryIdbFactory() as unknown as IDBFactory;
    const idbAdapter = new IndexedDbStorageAdapter<BoardRecord>({
      appId: DEFAULT_APP_ID,
      dbName: 'mig-idb',
      idbFactory,
      migrateRecord: migrateBoardRecord,
      validateRecord: isValidBoardRecord,
    });
    try {
      const count = await idbAdapter.importBundle({
        schemaVersion: 1,
        appId: DEFAULT_APP_ID,
        exportedAt: '2026-06-01T12:00:00.000Z',
        records: [
          {
            id: 'legacy-1',
            updatedAt: '2026-06-01T12:00:00.000Z',
            data: legacyV1Payload as unknown as BoardRecord,
          },
        ],
      });
      assert.equal(count, 1);
      const upgraded = await idbAdapter.get('legacy-1');
      assert.ok(upgraded);
      assert.equal(upgraded.data.votes['idea-1'].sam.value, 1);
      assert.equal(upgraded.data.votes['idea-1'].maya.value, 1);
      assert.equal(upgraded.data.notes.group, 'Everyone chip in £15');
      assert.equal(upgraded.data.shortlist[0].personalNote, 'Check harness sizing');
    } finally {
      await idbAdapter.close();
    }
  });
});

// ---------------------------------------------------------------------------
// BoardStore actions, sample separation, immutable shortlist, recoverable errors
// ---------------------------------------------------------------------------
describe('BoardStore & recoverable failures', () => {
  it('separates sample board, stores immutable shortlist snapshots, votes, notes, and surfaces save failures', async () => {
    const idbFactory = new MemoryIdbFactory() as unknown as IDBFactory;
    const adapter = new IndexedDbStorageAdapter<BoardRecord>({
      appId: DEFAULT_APP_ID,
      dbName: 'board-store-test',
      idbFactory,
      migrateRecord: migrateBoardRecord,
      validateRecord: isValidBoardRecord,
    });
    const store: BoardStore = createBoardStore(adapter);

    try {
      const sample = await store.getSampleBoard();
      assert.equal(sample.kind, 'sample');
      assert.equal(sample.id, SAMPLE_BOARD_ID);
      assert.match(sample.profile.description, /sketches birds/i);

      // Sample board is kept separate from personal boards
      assert.equal((await store.listPersonalBoards()).length, 0);

      await store.saveDraft('p1', makeProfile('p1'));
      assert.equal((await store.listPersonalBoards()).length, 1);

      const idea = makeIdea('idea-trail');
      await store.starIdea('p1', idea, 'Ask about torso length');
      // Mutate original idea object after starring; stored snapshot must remain immutable
      idea.title = 'MUTATED TITLE';

      await store.setBoardNote('p1', 'budget', 'Group split of £20 each');
      await store.castVote('p1', 'idea-trail', 'alice', 1);
      await store.castVote('p1', 'idea-trail', 'bob', 1);

      const loaded = await store.getBoard('p1');
      assert.ok(loaded);
      assert.equal(loaded.shortlist[0].idea.title, 'Trail-ready baby carrier');
      assert.equal(loaded.shortlist[0].personalNote, 'Ask about torso length');
      assert.equal(loaded.notes.budget, 'Group split of £20 each');
      assert.equal(loaded.votes['idea-trail'].alice.value, 1);
      assert.equal(loaded.votes['idea-trail'].bob.value, 1);

      // Recoverable save failure handling
      const failingAdapter: StorageAdapter<BoardRecord> = {
        tier: 1,
        list: () => adapter.list(),
        get: (id) => adapter.get(id),
        upsert: async () => {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        },
        remove: (id) => adapter.remove(id),
        subscribe: (l) => adapter.subscribe(l),
        exportBundle: () => adapter.exportBundle(),
        importBundle: (b, m) => adapter.importBundle(b, m),
      };
      const failingStore = createBoardStore(failingAdapter);
      const seenErrors: Array<StorageError | null> = [];
      failingStore.onError((err) => seenErrors.push(err));

      await assert.rejects(
        () => failingStore.saveDraft('p2', makeProfile('p2')),
        (err: unknown) =>
          err instanceof StorageError &&
          err.code === 'QUOTA_EXCEEDED' &&
          err.recoverable === true,
      );
      assert.equal(seenErrors.length, 1);
      assert.equal(seenErrors[0]?.code, 'QUOTA_EXCEEDED');
      failingStore.clearError();
      assert.equal(failingStore.getLastError(), null);
    } finally {
      await adapter.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Factory & Tier 2 Peer Replication Base
// ---------------------------------------------------------------------------
describe('Factory & ReplicationBaseAdapter (Tier 2)', () => {
  it('routes web startup to IndexedDB, rejects Tier 3/4, and enforces opted-in replication scope', async () => {
    const idbFactory = new MemoryIdbFactory() as unknown as IDBFactory;
    const tier1 = createStorageAdapter<BoardRecord>({
      tier: 1,
      appId: DEFAULT_APP_ID,
      dbName: 'factory-test',
      idbFactory,
      migrateRecord: migrateBoardRecord,
      validateRecord: isValidBoardRecord,
    });
    assert.equal(tier1.tier, 1);

    assert.throws(() => createStorageAdapter({ tier: 3 }));
    assert.throws(() => createStorageAdapter({ tier: 4 }));

    const tier2 = createStorageAdapter<BoardRecord>({
      tier: 2,
      appId: DEFAULT_APP_ID,
      base: tier1,
    }) as ReplicationBaseAdapter<BoardRecord>;
    assert.equal(tier2.tier, 2);

    try {
      // Sample board cannot be opted in
      assert.throws(
        () => tier2.optInBoard(SAMPLE_BOARD_ID),
        (err: unknown) => err instanceof StorageError && err.code === 'REPLICATION_UNAUTHORIZED',
      );

      // Non-opted-in personal board cannot be replicated
      await tier2.upsert('private-board', makeBoard('private-board'));
      await assert.rejects(
        () => tier2.getReplicationBase('private-board'),
        (err: unknown) => err instanceof StorageError && err.code === 'REPLICATION_UNAUTHORIZED',
      );

      // Opted-in board merges remote votes & notes deterministically
      tier2.optInBoard('shared-board');
      const localBoard = makeBoard('shared-board');
      localBoard.notes = { local: 'Bring wrapping paper' };
      localBoard.votes = {
        'idea-1': {
          alice: {
            ideaId: 'idea-1',
            voterId: 'alice',
            value: 1,
            updatedAt: '2026-12-27T01:00:00.000Z',
          },
        },
      };
      await tier2.upsert('shared-board', localBoard);

      const remoteBoard = makeBoard('shared-board');
      remoteBoard.updatedAt = '2026-12-27T02:00:00.000Z';
      remoteBoard.notes = { remote: 'Card already bought' };
      remoteBoard.votes = {
        'idea-1': {
          bob: {
            ideaId: 'idea-1',
            voterId: 'bob',
            value: 1,
            updatedAt: '2026-12-27T02:00:00.000Z',
          },
        },
      };

      const merged = await tier2.applyRemoteBoardUpdate('shared-board', {
        id: 'shared-board',
        updatedAt: remoteBoard.updatedAt,
        data: remoteBoard,
      });

      assert.equal(merged.data.notes.local, 'Bring wrapping paper');
      assert.equal(merged.data.notes.remote, 'Card already bought');
      assert.equal(merged.data.votes['idea-1'].alice.value, 1);
      assert.equal(merged.data.votes['idea-1'].bob.value, 1);
    } finally {
      await (tier1 as IndexedDbStorageAdapter<BoardRecord>).close();
    }
  });
});
