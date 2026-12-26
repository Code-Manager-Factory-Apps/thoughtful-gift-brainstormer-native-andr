/**
 * Web IndexedDB StorageAdapter implementation.
 * Supports schema migrations, atomic bundle imports, subscriptions, and recoverable errors.
 */
import { toRecoverableStorageError, StorageError } from './errors.ts';
import { CURRENT_SCHEMA_VERSION, DEFAULT_APP_ID } from './migrations.ts';
import type {
  ChangeListener,
  PortableBundle,
  RecordMigrator,
  RecordValidator,
  StorageAdapter,
  StoredRecord,
} from './types.ts';
import { validatePortableBundle } from './validation.ts';

const RECORDS_STORE = 'records';
const META_STORE = 'meta';

export interface IndexedDbAdapterOptions<T> {
  appId?: string;
  dbName?: string;
  schemaVersion?: number;
  migrateRecord?: RecordMigrator<T>;
  validateRecord?: RecordValidator<T>;
  idbFactory?: IDBFactory;
}

function sortRecordsDesc<T>(records: StoredRecord<T>[]): StoredRecord<T>[] {
  return [...records].sort((a, b) => {
    const cmp = b.updatedAt.localeCompare(a.updatedAt);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

function requestToPromise<R>(request: IDBRequest<R>): Promise<R> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export class IndexedDbStorageAdapter<T = Record<string, unknown>> implements StorageAdapter<T> {
  readonly tier = 1 as const;
  readonly appId: string;
  private readonly dbName: string;
  private readonly schemaVersion: number;
  private readonly migrateRecord?: RecordMigrator<T>;
  private readonly validateRecord?: RecordValidator<T>;
  private readonly idbFactory: IDBFactory;
  private readonly listeners = new Set<ChangeListener<T>>();
  private dbPromise: Promise<IDBDatabase> | null = null;
  private channel: BroadcastChannel | null = null;

  constructor(options?: IndexedDbAdapterOptions<T>) {
    this.appId = options?.appId ?? DEFAULT_APP_ID;
    this.dbName = options?.dbName ?? `kindred:idb:${this.appId}`;
    this.schemaVersion = options?.schemaVersion ?? CURRENT_SCHEMA_VERSION;
    this.migrateRecord = options?.migrateRecord;
    this.validateRecord = options?.validateRecord;

    const factory = options?.idbFactory ?? globalThis.indexedDB;
    if (!factory) {
      throw new StorageError(
        'PERSISTENCE_FAILED',
        'IndexedDB is not available in this browser environment.',
      );
    }
    this.idbFactory = factory;

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(`kindred:storage:${this.dbName}`);
        this.channel.onmessage = () => {
          void this.notifyListeners();
        };
      } catch {
        this.channel = null;
      }
    }
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = this.idbFactory.open(this.dbName, this.schemaVersion);
      } catch (err) {
        this.dbPromise = null;
        reject(toRecoverableStorageError(err, 'Could not open local browser storage.'));
        return;
      }

      req.onupgradeneeded = (event) => {
        const db = req.result;
        const tx = req.transaction;
        const oldVersion = event.oldVersion ?? 0;

        if (!db.objectStoreNames.contains(RECORDS_STORE)) {
          const store = db.createObjectStore(RECORDS_STORE, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: 'key' });
        }

        if (tx && oldVersion > 0 && oldVersion < this.schemaVersion && this.migrateRecord) {
          const store = tx.objectStore(RECORDS_STORE);
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const rec = cursor.value as StoredRecord<unknown>;
            try {
              const migrated = this.migrateRecord!(rec.data, oldVersion);
              cursor.update({ ...rec, data: migrated });
            } catch {
              // Keep record intact if a single legacy row fails; read-path will surface details.
            }
            cursor.continue();
          };
        }

        if (tx) {
          const meta = tx.objectStore(META_STORE);
          meta.put({ key: 'schemaVersion', value: this.schemaVersion });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        this.dbPromise = null;
        reject(toRecoverableStorageError(req.error, 'Could not open local browser storage.'));
      };
    });

    return this.dbPromise;
  }

  private normalizeStoredRecord(raw: StoredRecord<unknown>): StoredRecord<T> {
    const data = this.migrateRecord ? this.migrateRecord(raw.data) : (raw.data as T);
    return {
      id: raw.id,
      updatedAt: raw.updatedAt,
      data: structuredClone(data),
    };
  }

  private async notifyListeners(): Promise<void> {
    if (this.listeners.size === 0) return;
    const records = await this.list();
    for (const listener of this.listeners) {
      listener(records);
    }
  }

  private broadcastChange(): void {
    try {
      this.channel?.postMessage({ type: 'changed' });
    } catch {
      // Ignore broadcast errors in restricted contexts.
    }
  }

  async list(): Promise<StoredRecord<T>[]> {
    try {
      const db = await this.openDb();
      const tx = db.transaction(RECORDS_STORE, 'readonly');
      const store = tx.objectStore(RECORDS_STORE);
      const raw = (await requestToPromise(store.getAll())) as StoredRecord<unknown>[];
      await transactionDone(tx);
      const normalized = raw.map((rec) => this.normalizeStoredRecord(rec));
      return sortRecordsDesc(normalized);
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not read saved boards from browser storage.');
    }
  }

  async get(id: string): Promise<StoredRecord<T> | null> {
    try {
      const db = await this.openDb();
      const tx = db.transaction(RECORDS_STORE, 'readonly');
      const store = tx.objectStore(RECORDS_STORE);
      const raw = (await requestToPromise(store.get(id))) as StoredRecord<unknown> | undefined;
      await transactionDone(tx);
      return raw ? this.normalizeStoredRecord(raw) : null;
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not load that board from browser storage.');
    }
  }

  async upsert(id: string, data: T): Promise<StoredRecord<T>> {
    const normalizedData = this.migrateRecord ? this.migrateRecord(data) : data;
    if (this.validateRecord && !this.validateRecord(normalizedData)) {
      throw new StorageError('INVALID_BUNDLE', 'Cannot save an invalid board record.');
    }

    const record: StoredRecord<T> = {
      id,
      updatedAt: new Date().toISOString(),
      data: structuredClone(normalizedData),
    };

    try {
      const db = await this.openDb();
      const tx = db.transaction(RECORDS_STORE, 'readwrite');
      const store = tx.objectStore(RECORDS_STORE);
      await requestToPromise(store.put(record));
      await transactionDone(tx);
      await this.notifyListeners();
      this.broadcastChange();
      return structuredClone(record);
    } catch (err) {
      throw toRecoverableStorageError(err);
    }
  }

  async remove(id: string): Promise<boolean> {
    try {
      const db = await this.openDb();
      const tx = db.transaction(RECORDS_STORE, 'readwrite');
      const store = tx.objectStore(RECORDS_STORE);
      const existing = await requestToPromise(store.get(id));
      if (!existing) {
        await transactionDone(tx);
        return false;
      }
      await requestToPromise(store.delete(id));
      await transactionDone(tx);
      await this.notifyListeners();
      this.broadcastChange();
      return true;
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not remove that board.');
    }
  }

  subscribe(listener: ChangeListener<T>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async exportBundle(): Promise<PortableBundle<T>> {
    return {
      schemaVersion: this.schemaVersion,
      appId: this.appId,
      exportedAt: new Date().toISOString(),
      records: await this.list(),
    };
  }

  async importBundle(
    bundle: PortableBundle<T>,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<number> {
    // Validate and migrate all records BEFORE opening a write transaction (atomic rejection).
    const validated = validatePortableBundle<T>(bundle, {
      expectedAppId: this.appId,
      maxSchemaVersion: this.schemaVersion,
      migrateRecord: this.migrateRecord,
      validateRecord: this.validateRecord,
    });

    try {
      const db = await this.openDb();
      const tx = db.transaction(RECORDS_STORE, 'readwrite');
      const store = tx.objectStore(RECORDS_STORE);

      let applied = 0;
      if (mode === 'replace') {
        await requestToPromise(store.clear());
        for (const rec of validated.records) {
          await requestToPromise(store.put(rec));
          applied += 1;
        }
      } else {
        for (const rec of validated.records) {
          const prev = (await requestToPromise(store.get(rec.id))) as StoredRecord<T> | undefined;
          if (!prev || rec.updatedAt >= prev.updatedAt) {
            await requestToPromise(store.put(rec));
            applied += 1;
          }
        }
      }

      await transactionDone(tx);
      await this.notifyListeners();
      this.broadcastChange();
      return applied;
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not import the bundle into local storage.');
    }
  }

  async close(): Promise<void> {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    if (this.dbPromise) {
      const db = await this.dbPromise;
      db.close();
      this.dbPromise = null;
    }
  }
}
