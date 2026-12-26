/**
 * High-level BoardStore for board actions, immutable shortlist snapshots, notes, votes,
 * sample-board separation, subscriptions, and recoverable save-failure reporting.
 */
import type { GiftIdea, PersonProfile, Refinement, ShortlistEntry } from '../contracts.ts';
import { StorageError, toRecoverableStorageError } from './errors.ts';
import { CURRENT_SCHEMA_VERSION, SAMPLE_BOARD_ID } from './migrations.ts';
import type { BoardRecord, PortableBundle, StorageAdapter, VoteValue } from './types.ts';

export type BoardListListener = (boards: BoardRecord[]) => void;
export type BoardListener = (board: BoardRecord | null) => void;
export type StorageErrorListener = (error: StorageError | null) => void;

export function createSampleAuntBoard(): BoardRecord {
  const now = new Date().toISOString();
  const sampleIdea: GiftIdea = {
    id: 'sample-idea-field-sketchbook',
    conceptId: 'field-sketchbook-kit',
    title: 'Pocket watercolour & bird-sketching pad',
    family: 'practical',
    matchedCues: ['sketches birds', 'flat overlooking a park'],
    reason: 'Compact enough for the window sill or a morning bench walk in the park.',
    minimumPricePence: 1800,
    maximumPricePence: 3200,
    sustainabilityBasis: 'Refillable brass palette and recycled cotton paper',
    diyEligible: false,
    scoreExplanations: ['Matches bird sketching and new park view'],
  };

  return {
    id: SAMPLE_BOARD_ID,
    kind: 'sample',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    profile: {
      id: SAMPLE_BOARD_ID,
      description: 'My aunt who sketches birds and just moved to a flat overlooking a park.',
      relationship: 'Aunt',
      interests: ['birdwatching', 'sketching', 'watercolour'],
      traits: ['observant', 'patient'],
      lifeEvents: ['moved to a new flat'],
      memory: 'Spotting goldfinches together from the garden bench last spring.',
      exclusions: ['scented candles'],
      occasion: 'Housewarming',
      maximumBudgetPence: 4500,
    },
    refinement: {
      maximumPricePence: 4500,
      families: [],
      sustainableOnly: false,
      noShoppingNeeded: false,
      tweak: '',
    },
    ideas: [sampleIdea],
    shortlist: [
      {
        idea: structuredClone(sampleIdea),
        personalNote: 'Check if she prefers cold-press paper.',
        savedAt: now,
      },
    ],
    notes: {
      general: 'Sample board — kept separate from your personal boards.',
    },
    votes: {},
    replication: { optedIn: false },
    createdAt: now,
    updatedAt: now,
  };
}

function defaultRefinement(maxPence: number): Refinement {
  return {
    maximumPricePence: maxPence,
    families: [],
    sustainableOnly: false,
    noShoppingNeeded: false,
    tweak: '',
  };
}

export class BoardStore {
  private readonly adapter: StorageAdapter<BoardRecord>;
  private readonly errorListeners = new Set<StorageErrorListener>();
  private lastError: StorageError | null = null;

  constructor(adapter: StorageAdapter<BoardRecord>) {
    this.adapter = adapter;
  }

  getLastError(): StorageError | null {
    return this.lastError;
  }

  clearError(): void {
    this.lastError = null;
    for (const listener of this.errorListeners) listener(null);
  }

  onError(listener: StorageErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  private recordError(err: unknown, fallbackMessage?: string): StorageError {
    const storageErr = toRecoverableStorageError(err, fallbackMessage);
    this.lastError = storageErr;
    for (const listener of this.errorListeners) listener(storageErr);
    return storageErr;
  }

  private async writeBoard(board: BoardRecord): Promise<BoardRecord> {
    try {
      const next: BoardRecord = {
        ...structuredClone(board),
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
      };
      const saved = await this.adapter.upsert(next.id, next);
      this.clearError();
      return saved.data;
    } catch (err) {
      throw this.recordError(err);
    }
  }

  async listAllBoards(): Promise<BoardRecord[]> {
    const records = await this.adapter.list();
    return records.map((r) => r.data);
  }

  async listPersonalBoards(): Promise<BoardRecord[]> {
    const all = await this.listAllBoards();
    return all.filter((b) => b.kind === 'personal');
  }

  async getBoard(boardId: string): Promise<BoardRecord | null> {
    const rec = await this.adapter.get(boardId);
    return rec ? rec.data : null;
  }

  async getSampleBoard(): Promise<BoardRecord> {
    const existing = await this.getBoard(SAMPLE_BOARD_ID);
    if (existing) return existing;
    return this.writeBoard(createSampleAuntBoard());
  }

  async saveDraft(
    boardId: string,
    profile: PersonProfile,
    refinement?: Refinement,
    ideas?: GiftIdea[],
  ): Promise<BoardRecord> {
    const existing = await this.getBoard(boardId);
    const now = new Date().toISOString();

    const next: BoardRecord = existing
      ? {
          ...existing,
          profile: structuredClone(profile),
          refinement: refinement ? structuredClone(refinement) : existing.refinement,
          ideas: ideas ? structuredClone(ideas) : existing.ideas,
        }
      : {
          id: boardId,
          kind: boardId === SAMPLE_BOARD_ID ? 'sample' : 'personal',
          schemaVersion: CURRENT_SCHEMA_VERSION,
          profile: structuredClone(profile),
          refinement: refinement
            ? structuredClone(refinement)
            : defaultRefinement(profile.maximumBudgetPence),
          ideas: ideas ? structuredClone(ideas) : [],
          shortlist: [],
          notes: {},
          votes: {},
          replication: { optedIn: false },
          createdAt: now,
          updatedAt: now,
        };

    return this.writeBoard(next);
  }

  async starIdea(
    boardId: string,
    idea: GiftIdea,
    personalNote = '',
  ): Promise<BoardRecord> {
    const board = await this.getBoard(boardId);
    if (!board) {
      throw this.recordError(
        new StorageError('PERSISTENCE_FAILED', 'Save a person profile before starring an idea.'),
      );
    }

    // Store an immutable snapshot of the idea at the moment it was starred.
    const snapshotIdea = structuredClone(idea);
    const existingIdx = board.shortlist.findIndex((entry) => entry.idea.id === idea.id);
    const nextShortlist = [...board.shortlist];
    const entry: ShortlistEntry = {
      idea: snapshotIdea,
      personalNote:
        existingIdx >= 0 && personalNote === ''
          ? nextShortlist[existingIdx].personalNote
          : personalNote,
      savedAt:
        existingIdx >= 0 ? nextShortlist[existingIdx].savedAt : new Date().toISOString(),
    };

    if (existingIdx >= 0) {
      nextShortlist[existingIdx] = entry;
    } else {
      nextShortlist.push(entry);
    }

    return this.writeBoard({ ...board, shortlist: nextShortlist });
  }

  async unstarIdea(boardId: string, ideaId: string): Promise<BoardRecord> {
    const board = await this.getBoard(boardId);
    if (!board) {
      throw this.recordError(
        new StorageError('PERSISTENCE_FAILED', 'Board could not be found.'),
      );
    }
    const nextShortlist = board.shortlist.filter((entry) => entry.idea.id !== ideaId);
    return this.writeBoard({ ...board, shortlist: nextShortlist });
  }

  async setShortlistNote(
    boardId: string,
    ideaId: string,
    personalNote: string,
  ): Promise<BoardRecord> {
    const board = await this.getBoard(boardId);
    if (!board) {
      throw this.recordError(
        new StorageError('PERSISTENCE_FAILED', 'Board could not be found.'),
      );
    }
    const nextShortlist = board.shortlist.map((entry) =>
      entry.idea.id === ideaId ? { ...entry, personalNote } : entry,
    );
    return this.writeBoard({ ...board, shortlist: nextShortlist });
  }

  async setBoardNote(boardId: string, key: string, note: string): Promise<BoardRecord> {
    const board = await this.getBoard(boardId);
    if (!board) {
      throw this.recordError(
        new StorageError('PERSISTENCE_FAILED', 'Board could not be found.'),
      );
    }
    const nextNotes = { ...board.notes, [key]: note };
    return this.writeBoard({ ...board, notes: nextNotes });
  }

  async castVote(
    boardId: string,
    ideaId: string,
    voterId: string,
    value: VoteValue,
  ): Promise<BoardRecord> {
    const board = await this.getBoard(boardId);
    if (!board) {
      throw this.recordError(
        new StorageError('PERSISTENCE_FAILED', 'Board could not be found.'),
      );
    }
    const nextVotes = structuredClone(board.votes);
    const ideaVotes = (nextVotes[ideaId] ??= {});
    ideaVotes[voterId] = {
      ideaId,
      voterId,
      value,
      updatedAt: new Date().toISOString(),
    };
    return this.writeBoard({ ...board, votes: nextVotes });
  }

  async deleteBoard(boardId: string): Promise<boolean> {
    try {
      const removed = await this.adapter.remove(boardId);
      this.clearError();
      return removed;
    } catch (err) {
      throw this.recordError(err, 'Could not delete that board.');
    }
  }

  subscribePersonalBoards(listener: BoardListListener): () => void {
    return this.adapter.subscribe((records) => {
      listener(records.map((r) => r.data).filter((b) => b.kind === 'personal'));
    });
  }

  subscribeBoard(boardId: string, listener: BoardListener): () => void {
    return this.adapter.subscribe((records) => {
      const found = records.find((r) => r.id === boardId);
      listener(found ? found.data : null);
    });
  }

  async exportBundle(): Promise<PortableBundle<BoardRecord>> {
    return this.adapter.exportBundle();
  }

  async importBundle(
    bundle: PortableBundle<BoardRecord>,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<number> {
    try {
      const count = await this.adapter.importBundle(bundle, mode);
      this.clearError();
      return count;
    } catch (err) {
      throw this.recordError(err, 'Could not import that bundle.');
    }
  }
}

export function createBoardStore(adapter: StorageAdapter<BoardRecord>): BoardStore {
  return new BoardStore(adapter);
}
