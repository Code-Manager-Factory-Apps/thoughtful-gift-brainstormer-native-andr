/**
 * Recoverable storage errors surfaced to UI / board actions without crashing the app.
 */
export type StorageErrorCode =
  | 'QUOTA_EXCEEDED'
  | 'INVALID_BUNDLE'
  | 'PERSISTENCE_FAILED'
  | 'MIGRATION_FAILED'
  | 'NATIVE_UNAVAILABLE'
  | 'REPLICATION_UNAUTHORIZED';

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly recoverable: boolean;
  readonly userMessage: string;
  override readonly cause?: unknown;

  constructor(
    code: StorageErrorCode,
    userMessage: string,
    options?: { recoverable?: boolean; cause?: unknown; detail?: string },
  ) {
    super(options?.detail ?? userMessage);
    this.name = 'StorageError';
    this.code = code;
    this.recoverable = options?.recoverable ?? true;
    this.userMessage = userMessage;
    this.cause = options?.cause;
  }
}

export function toRecoverableStorageError(
  error: unknown,
  fallbackMessage = 'Could not save your changes right now. Your current work is still on screen.',
): StorageError {
  if (error instanceof StorageError) return error;

  const message = error instanceof Error ? error.message : String(error);
  const isQuota =
    (typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      (error.name === 'QuotaExceededError' || error.code === 22)) ||
    /quota/i.test(message);

  if (isQuota) {
    return new StorageError(
      'QUOTA_EXCEEDED',
      'Storage space on this device is full. Try exporting and removing an older board.',
      { recoverable: true, cause: error, detail: message },
    );
  }

  return new StorageError('PERSISTENCE_FAILED', fallbackMessage, {
    recoverable: true,
    cause: error,
    detail: message,
  });
}
