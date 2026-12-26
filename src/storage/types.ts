/**
 * Universal 4-Tier StorageAdapter Contract (adapted from Code Manager Meta-Factory)
 * Design Rule: UI components NEVER import SQLite, IndexedDB, or replication internals directly.
 * All reads/writes go strictly through StorageAdapter<T> or BoardStore.
 */
import type {
  BoardSnapshot,
  GiftIdea,
  PersonProfile,
  Refinement,
  ShortlistEntry,
} from '../contracts.ts';

export interface StoredRecord<T = Record<string, unknown>> {
  id: string;
  updatedAt: string;
  data: T;
}

export interface PortableBundle<T = Record<string, unknown>> {
  schemaVersion: number;
  appId: string;
  exportedAt: string;
  records: StoredRecord<T>[];
}

export type ChangeListener<T> = (records: StoredRecord<T>[]) => void;

export interface StorageAdapter<T = Record<string, unknown>> {
  readonly tier: 1 | 2 | 3 | 4;
  list(): Promise<StoredRecord<T>[]>;
  get(id: string): Promise<StoredRecord<T> | null>;
  upsert(id: string, data: T): Promise<StoredRecord<T>>;
  remove(id: string): Promise<boolean>;
  subscribe(listener: ChangeListener<T>): () => void;
  exportBundle(): Promise<PortableBundle<T>>;
  importBundle(bundle: PortableBundle<T>, mode?: 'merge' | 'replace'): Promise<number>;
}

export type BoardKind = 'personal' | 'sample';

export type VoteValue = 1 | -1 | 0;

export interface VoteEntry {
  ideaId: string;
  voterId: string;
  value: VoteValue;
  updatedAt: string;
}

export interface BoardReplicationMeta {
  optedIn: boolean;
  roomId?: string;
  lastSyncedAt?: string;
}

export interface BoardRecord extends BoardSnapshot {
  id: string;
  kind: BoardKind;
  schemaVersion: number;
  profile: PersonProfile;
  refinement: Refinement;
  ideas: GiftIdea[];
  shortlist: ShortlistEntry[];
  notes: Record<string, string>;
  votes: Record<string, Record<string, VoteEntry>>;
  replication: BoardReplicationMeta;
  createdAt: string;
  updatedAt: string;
}

export type RecordMigrator<T> = (raw: unknown, fromVersion?: number) => T;
export type RecordValidator<T> = (record: unknown) => record is T;
