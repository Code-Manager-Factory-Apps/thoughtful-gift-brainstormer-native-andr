/**
 * Strict validation for portable bundles and stored records.
 * Used before any mutation so invalid imports are rejected atomically.
 */
import { StorageError } from './errors.ts';
import { CURRENT_SCHEMA_VERSION, migrateBoardRecord } from './migrations.ts';
import type { BoardRecord, PortableBundle, RecordValidator, StoredRecord } from './types.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 10) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

export function isValidRecordId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !CONTROL_CHARS_RE.test(value)
  );
}

export function isValidBoardRecord(value: unknown): value is BoardRecord {
  if (!isPlainObject(value)) return false;
  if (!isValidRecordId(value.id)) return false;
  if (value.kind !== 'personal' && value.kind !== 'sample') return false;
  if (!isPlainObject(value.profile) || typeof value.profile.id !== 'string') return false;
  if (!isPlainObject(value.refinement)) return false;
  if (!Array.isArray(value.ideas)) return false;
  if (!Array.isArray(value.shortlist)) return false;
  if (!isPlainObject(value.notes)) return false;
  if (!isPlainObject(value.votes)) return false;
  if (!isPlainObject(value.replication)) return false;
  return true;
}

export interface BundleValidationOptions<T> {
  expectedAppId?: string;
  maxSchemaVersion?: number;
  migrateRecord?: (raw: unknown, fromVersion: number) => T;
  validateRecord?: RecordValidator<T>;
}

/**
 * Validates every header field and every record in a PortableBundle.
 * Returns normalized/migrated records or throws StorageError('INVALID_BUNDLE') before any write.
 */
export function validatePortableBundle<T = Record<string, unknown>>(
  bundle: unknown,
  options?: BundleValidationOptions<T>,
): { schemaVersion: number; appId: string; exportedAt: string; records: StoredRecord<T>[] } {
  const maxSchemaVersion = options?.maxSchemaVersion ?? CURRENT_SCHEMA_VERSION;

  if (!isPlainObject(bundle)) {
    throw new StorageError('INVALID_BUNDLE', 'The import file is not a valid bundle object.');
  }

  const { schemaVersion, appId, exportedAt, records } = bundle;

  if (
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1 ||
    schemaVersion > maxSchemaVersion
  ) {
    throw new StorageError(
      'INVALID_BUNDLE',
      `Unsupported bundle schema version (${String(schemaVersion)}).`,
    );
  }

  if (typeof appId !== 'string' || appId.trim().length === 0) {
    throw new StorageError('INVALID_BUNDLE', 'Bundle is missing a valid appId.');
  }

  if (options?.expectedAppId && appId !== options.expectedAppId) {
    throw new StorageError(
      'INVALID_BUNDLE',
      `Bundle belongs to "${appId}", not "${options.expectedAppId}".`,
    );
  }

  if (!isValidIsoTimestamp(exportedAt)) {
    throw new StorageError('INVALID_BUNDLE', 'Bundle has an invalid export timestamp.');
  }

  if (!Array.isArray(records)) {
    throw new StorageError('INVALID_BUNDLE', 'Bundle records must be an array.');
  }

  const seenIds = new Set<string>();
  const validated: StoredRecord<T>[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!isPlainObject(rec)) {
      throw new StorageError('INVALID_BUNDLE', `Record at index ${i} is not an object.`);
    }
    if (!isValidRecordId(rec.id)) {
      throw new StorageError('INVALID_BUNDLE', `Record at index ${i} has an invalid id.`);
    }
    if (seenIds.has(rec.id)) {
      throw new StorageError('INVALID_BUNDLE', `Bundle contains duplicate record id "${rec.id}".`);
    }
    seenIds.add(rec.id);

    if (!isValidIsoTimestamp(rec.updatedAt)) {
      throw new StorageError(
        'INVALID_BUNDLE',
        `Record "${rec.id}" has an invalid updatedAt timestamp.`,
      );
    }

    if (!isPlainObject(rec.data)) {
      throw new StorageError('INVALID_BUNDLE', `Record "${rec.id}" data must be an object.`);
    }

    let data: unknown = rec.data;
    if (options?.migrateRecord) {
      try {
        data = options.migrateRecord(data, schemaVersion);
      } catch (err) {
        throw new StorageError(
          'INVALID_BUNDLE',
          `Record "${rec.id}" could not be migrated from schema v${schemaVersion}.`,
          { cause: err },
        );
      }
    }

    if (options?.validateRecord && !options.validateRecord(data)) {
      throw new StorageError('INVALID_BUNDLE', `Record "${rec.id}" failed validation.`);
    }

    validated.push({
      id: rec.id,
      updatedAt: rec.updatedAt,
      data: structuredClone(data) as T,
    });
  }

  return {
    schemaVersion,
    appId,
    exportedAt,
    records: validated,
  };
}

export function validateBoardBundle(
  bundle: unknown,
  expectedAppId?: string,
): PortableBundle<BoardRecord> {
  return validatePortableBundle<BoardRecord>(bundle, {
    expectedAppId,
    migrateRecord: (raw, fromVersion) => migrateBoardRecord(raw, fromVersion),
    validateRecord: isValidBoardRecord,
  });
}
