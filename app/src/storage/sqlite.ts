/**
 * Native SQLite StorageAdapter implementation via Tauri command gateway.
 * Always guards native imports/calls behind `__TAURI_INTERNALS__` unless a test bridge is injected.
 */
import { StorageError, toRecoverableStorageError } from './errors.ts';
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

export type NativeInvokeFn = <R>(command: string, args?: Record<string, unknown>) => Promise<R>;

export interface SqliteAdapterOptions<T> {
  appId?: string;
  schemaVersion?: number;
  migrateRecord?: RecordMigrator<T>;
  validateRecord?: RecordValidator<T>;
  invoke?: NativeInvokeFn;
}

export function isTauriAvailable(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function defaultTauriInvoke<R>(
  command: string,
  args?: Record<string, unknown>,
): Promise<R> {
  if (!isTauriAvailable()) {
    throw new StorageError(
      'NATIVE_UNAVAILABLE',
      'Native SQLite storage is only available inside the desktop or mobile app.',
      { recoverable: true },
    );
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<R>(command, args);
}

function sortRecordsDesc<T>(records: StoredRecord<T>[]): StoredRecord<T>[] {
  return [...records].sort((a, b) => {
    const cmp = b.updatedAt.localeCompare(a.updatedAt);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

export class SqliteStorageAdapter<T = Record<string, unknown>> implements StorageAdapter<T> {
  readonly tier = 1 as const;
  readonly appId: string;
  private readonly schemaVersion: number;
  private readonly migrateRecord?: RecordMigrator<T>;
  private readonly validateRecord?: RecordValidator<T>;
  private readonly invokeFn: NativeInvokeFn;
  private readonly listeners = new Set<ChangeListener<T>>();

  constructor(options?: SqliteAdapterOptions<T>) {
    this.appId = options?.appId ?? DEFAULT_APP_ID;
    this.schemaVersion = options?.schemaVersion ?? CURRENT_SCHEMA_VERSION;
    this.migrateRecord = options?.migrateRecord;
    this.validateRecord = options?.validateRecord;
    this.invokeFn = options?.invoke ?? defaultTauriInvoke;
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

  async list(): Promise<StoredRecord<T>[]> {
    try {
      const raw = await this.invokeFn<StoredRecord<unknown>[]>('storage_list', {
        appId: this.appId,
      });
      return sortRecordsDesc(raw.map((rec) => this.normalizeStoredRecord(rec)));
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not read saved boards from device storage.');
    }
  }

  async get(id: string): Promise<StoredRecord<T> | null> {
    try {
      const raw = await this.invokeFn<StoredRecord<unknown> | null>('storage_get', {
        appId: this.appId,
        id,
      });
      return raw ? this.normalizeStoredRecord(raw) : null;
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not load that board from device storage.');
    }
  }

  async upsert(id: string, data: T): Promise<StoredRecord<T>> {
    const normalizedData = this.migrateRecord ? this.migrateRecord(data) : data;
    if (this.validateRecord && !this.validateRecord(normalizedData)) {
      throw new StorageError('INVALID_BUNDLE', 'Cannot save an invalid board record.');
    }

    const updatedAt = new Date().toISOString();
    try {
      const saved = await this.invokeFn<StoredRecord<unknown>>('storage_upsert', {
        appId: this.appId,
        id,
        updatedAt,
        data: normalizedData,
        schemaVersion: this.schemaVersion,
      });
      const normalized = this.normalizeStoredRecord(saved);
      await this.notifyListeners();
      return normalized;
    } catch (err) {
      throw toRecoverableStorageError(err);
    }
  }

  async remove(id: string): Promise<boolean> {
    try {
      const removed = await this.invokeFn<boolean>('storage_remove', {
        appId: this.appId,
        id,
      });
      if (removed) {
        await this.notifyListeners();
      }
      return removed;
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
    try {
      const bundle = await this.invokeFn<PortableBundle<unknown>>('storage_export_bundle', {
        appId: this.appId,
        schemaVersion: this.schemaVersion,
      });
      return {
        schemaVersion: this.schemaVersion,
        appId: bundle.appId ?? this.appId,
        exportedAt: bundle.exportedAt ?? new Date().toISOString(),
        records: sortRecordsDesc(bundle.records.map((rec) => this.normalizeStoredRecord(rec))),
      };
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not export boards from device storage.');
    }
  }

  async importBundle(
    bundle: PortableBundle<T>,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<number> {
    const validated = validatePortableBundle<T>(bundle, {
      expectedAppId: this.appId,
      maxSchemaVersion: this.schemaVersion,
      migrateRecord: this.migrateRecord,
      validateRecord: this.validateRecord,
    });

    try {
      const count = await this.invokeFn<number>('storage_import_bundle', {
        appId: this.appId,
        bundle: validated,
        mode,
        schemaVersion: this.schemaVersion,
      });
      await this.notifyListeners();
      return count;
    } catch (err) {
      throw toRecoverableStorageError(err, 'Could not import the bundle into device storage.');
    }
  }
}
