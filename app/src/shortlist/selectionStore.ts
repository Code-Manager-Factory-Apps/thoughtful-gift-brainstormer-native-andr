import type { GiftIdea, ShortlistEntry, StorageAdapter } from '../contracts';

export const SHORTLIST_STORAGE_KEY = 'kindred.shortlist.v1';
export type GroupVotes = Record<string, Record<string, number>>;
export interface SelectionSnapshot { picks: ShortlistEntry[]; votes: GroupVotes }
const empty = (): SelectionSnapshot => ({ picks: [], votes: {} });

/** Local durable selection state. Regenerating ideas never replaces saved snapshots. */
export class SelectionStore {
  private snapshot: SelectionSnapshot = empty();
  private readonly listeners = new Set<(snapshot: SelectionSnapshot) => void>();
  private ready: Promise<void>;

  constructor(private readonly storage: StorageAdapter, private readonly key = SHORTLIST_STORAGE_KEY) {
    this.ready = this.load();
  }
  async initialize(): Promise<void> { await this.ready; }
  get value(): SelectionSnapshot { return structuredClone(this.snapshot); }
  subscribe(listener: (snapshot: SelectionSnapshot) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  async toggle(idea: GiftIdea): Promise<boolean> {
    await this.ready;
    const exists = this.snapshot.picks.some((entry) => entry.idea.id === idea.id);
    if (exists) this.snapshot.picks = this.snapshot.picks.filter((entry) => entry.idea.id !== idea.id);
    else this.snapshot.picks = [...this.snapshot.picks, { idea: structuredClone(idea), personalNote: '', savedAt: new Date().toISOString() }];
    await this.persist(); return !exists;
  }
  async setNote(ideaId: string, personalNote: string): Promise<void> {
    await this.ready;
    this.snapshot.picks = this.snapshot.picks.map((entry) => entry.idea.id === ideaId ? { ...entry, personalNote } : entry);
    await this.persist();
  }
  async remove(ideaId: string): Promise<void> { await this.ready; this.snapshot.picks = this.snapshot.picks.filter((entry) => entry.idea.id !== ideaId); await this.persist(); }
  async setVote(ideaId: string, voterId: string, value: number): Promise<void> {
    await this.ready;
    const votes = { ...(this.snapshot.votes[ideaId] ?? {}) };
    if (value === 0) delete votes[voterId]; else votes[voterId] = Math.max(-1, Math.min(1, Math.trunc(value)));
    if (Object.keys(votes).length) this.snapshot.votes[ideaId] = votes; else delete this.snapshot.votes[ideaId];
    await this.persist();
  }
  voteTotal(ideaId: string): number { return Object.values(this.snapshot.votes[ideaId] ?? {}).reduce((sum, vote) => sum + vote, 0); }

  private async load(): Promise<void> {
    const serialized = await this.storage.get(this.key);
    if (!serialized) return;
    try {
      const parsed = JSON.parse(serialized) as Partial<SelectionSnapshot>;
      if (Array.isArray(parsed.picks)) this.snapshot.picks = parsed.picks.filter((entry): entry is ShortlistEntry => !!entry?.idea?.id && typeof entry.personalNote === 'string');
      if (parsed.votes && typeof parsed.votes === 'object') this.snapshot.votes = parsed.votes as GroupVotes;
    } catch { this.snapshot = empty(); }
  }
  private async persist(): Promise<void> {
    await this.storage.set(this.key, JSON.stringify(this.snapshot));
    const value = this.value; this.listeners.forEach((listener) => listener(value));
  }
}

/** Comparison is deliberately constrained to two or three columns. */
export function toggleComparison(current: readonly string[], ideaId: string): string[] {
  if (current.includes(ideaId)) return current.filter((id) => id !== ideaId);
  return current.length >= 3 ? [...current.slice(1), ideaId] : [...current, ideaId];
}

export function comparisonIdsAreValid(ids: readonly string[]): boolean { return ids.length >= 2 && ids.length <= 3; }
