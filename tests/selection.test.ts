import { filterIdeas, toggleFamily } from '../src/results/selection';
import { comparisonIdsAreValid, SelectionStore, toggleComparison } from '../src/shortlist/selectionStore';
import type { GiftIdea, StorageAdapter } from '../src/contracts';

const assert = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };
const idea = (id: string, family: GiftIdea['family'], extra: Partial<GiftIdea> = {}): GiftIdea => ({
  id, conceptId: id, title: `${id} trail keepsake`, family, matchedCues: ['hiking', 'new baby'],
  reason: 'A personal fit for their hiking life and new baby.', minimumPricePence: 2000, maximumPricePence: 4500,
  sustainabilityBasis: 'Use a map already at home.', diyEligible: true, activitySteps: ['Choose a favourite route.'],
  scoreExplanations: ['Connects two personal details.'], ...extra,
});

class MemoryStorage implements StorageAdapter {
  private values = new Map<string, string>(); private listeners = new Set<(key: string) => void>();
  async get(key: string): Promise<string | undefined> { return this.values.get(key); }
  async set(key: string, value: string): Promise<void> { this.values.set(key, value); this.listeners.forEach((listener) => listener(key)); }
  async remove(key: string): Promise<void> { this.values.delete(key); }
  subscribe(listener: (key: string) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}

export async function runSelectionTests(): Promise<void> {
  const first = idea('trail-map', 'sentimental'); const costly = idea('trail-day', 'experience', { minimumPricePence: 6000, maximumPricePence: 9000, sustainabilityBasis: undefined, diyEligible: false });
  assert(filterIdeas([first, costly], { families: [], sustainableOnly: true, noShoppingNeeded: false, tweak: '' }).length === 1, 'Sustainability should narrow results.');
  assert(filterIdeas([first, costly], { families: [], maximumPricePence: 5000, sustainableOnly: false, noShoppingNeeded: false, tweak: '' }).length === 1, 'Price should narrow results.');
  assert(toggleFamily(['practical'], 'handmade').length === 2, 'Family filter should add a selected family.');
  assert(toggleFamily(['practical', 'handmade'], 'practical').length === 1, 'Family filter should remove a selected family.');
  assert(!comparisonIdsAreValid(['one']) && comparisonIdsAreValid(['one', 'two']) && comparisonIdsAreValid(['one', 'two', 'three']) && !comparisonIdsAreValid(['1', '2', '3', '4']), 'Comparison must contain two or three picks.');
  assert(toggleComparison(['one', 'two', 'three'], 'four').join(',') === 'two,three,four', 'Comparison selection should stay capped at three.');
  const storage = new MemoryStorage(); const selection = new SelectionStore(storage); await selection.initialize();
  await selection.toggle(first); await selection.setNote(first.id, 'Make the route map by hand.'); await selection.setVote(first.id, 'device-a', 1);
  const afterRegeneration = new SelectionStore(storage); await afterRegeneration.initialize();
  assert(afterRegeneration.value.picks[0]?.idea.title === first.title, 'Saved idea snapshots should survive regenerated suggestions.');
  assert(afterRegeneration.value.picks[0]?.personalNote.includes('by hand') && afterRegeneration.value.votes[first.id]?.['device-a'] === 1, 'Notes and votes should persist.');
  await afterRegeneration.setVote(first.id, 'device-a', 0);
  assert(afterRegeneration.voteTotal(first.id) === 0, 'A participant can withdraw their vote.');
}
