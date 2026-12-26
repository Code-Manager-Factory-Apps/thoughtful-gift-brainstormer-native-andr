import type { GiftIdea, GiftFamily, Refinement } from '../contracts';
import { DEFAULT_REFINEMENT, filterIdeas, formatBand, toggleFamily } from './selection';
import './results.css';

export interface ResultsState {
  ideas: readonly GiftIdea[];
  refinement?: Refinement;
  shortlistedIds: ReadonlySet<string>;
  shared: boolean;
  votes?: Readonly<Record<string, number>>;
}

export interface ResultsActions {
  refine(value: Refinement): void;
  star(idea: GiftIdea): void;
  vote?(ideaId: string, value: number): void;
  suggestGroup?(idea: GiftIdea): void;
}

const families: Array<[GiftFamily, string]> = [
  ['practical', 'Practical'], ['experience', 'Experience'], ['handmade', 'Handmade'],
  ['sentimental', 'Sentimental'], ['next-step', 'Next step'],
];
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el;
};
const button = (label: string, onClick: () => void, className = 'gift-action'): HTMLButtonElement => {
  const el = node('button', className, label); el.type = 'button'; el.addEventListener('click', onClick); return el;
};
const moneyInput = (label: string, value: number | undefined, onChange: (value?: number) => void): HTMLElement => {
  const wrap = node('label', 'refine-money', label);
  const input = node('input'); input.type = 'number'; input.min = '0'; input.step = '100'; input.inputMode = 'numeric';
  input.value = value === undefined ? '' : String(Math.round(value / 100)); input.setAttribute('aria-label', `${label} in pounds`);
  input.addEventListener('change', () => onChange(input.value === '' ? undefined : Math.max(0, Number(input.value) * 100)));
  wrap.append(input); return wrap;
};

export function renderResults(container: HTMLElement, state: ResultsState, actions: ResultsActions): void {
  container.replaceChildren();
  const refinement = state.refinement ?? DEFAULT_REFINEMENT;
  const filtered = filterIdeas(state.ideas, refinement);
  const heading = node('div', 'results-heading-row');
  const title = node('h2', '', 'Ideas shaped around them'); title.id = 'results-heading'; title.tabIndex = -1;
  heading.append(title, node('span', 'result-count', `${filtered.length} ${filtered.length === 1 ? 'idea' : 'ideas'}`));
  container.append(heading);

  const filters = node('section', 'refinement-panel');
  filters.setAttribute('aria-label', 'Refine gift ideas');
  const update = (patch: Partial<Refinement>): void => actions.refine({ ...refinement, ...patch });
  const price = node('div', 'refine-price');
  price.append(moneyInput('From', refinement.minimumPricePence, (v) => update({ minimumPricePence: v })), moneyInput('Up to', refinement.maximumPricePence, (v) => update({ maximumPricePence: v })));
  filters.append(price);
  const familyRow = node('div', 'family-filters');
  familyRow.setAttribute('aria-label', 'Gift type');
  for (const [family, label] of families) {
    const chip = button(`${refinement.families.includes(family) ? '✓ ' : ''}${label}`, () => update({ families: toggleFamily(refinement.families, family) }), 'filter-chip');
    chip.setAttribute('aria-pressed', String(refinement.families.includes(family))); familyRow.append(chip);
  }
  filters.append(familyRow);
  const toggles = node('div', 'refine-toggles');
  for (const [key, label] of [['sustainableOnly', 'Sustainable only'], ['noShoppingNeeded', 'No shopping needed · DIY']] as const) {
    const checked = refinement[key]; const toggle = button(`${checked ? '✓' : '○'} ${label}`, () => update({ [key]: !checked }), 'refine-toggle');
    toggle.setAttribute('aria-pressed', String(checked)); toggles.append(toggle);
  }
  filters.append(toggles);
  const tweakLabel = node('label', 'tweak-label', 'A little more specific');
  const tweak = node('input', 'tweak-input'); tweak.type = 'text'; tweak.maxLength = 100; tweak.placeholder = 'e.g. more outdoors, less tech'; tweak.value = refinement.tweak; tweakLabel.append(tweak);
  tweak.addEventListener('change', () => update({ tweak: tweak.value }));
  tweak.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); update({ tweak: tweak.value }); } });
  filters.append(tweakLabel, button('Clear filters', () => actions.refine({ ...DEFAULT_REFINEMENT }), 'clear-filters'));
  container.append(filters);

  if (!filtered.length) {
    const empty = node('section', 'results-empty'); empty.setAttribute('role', 'status');
    empty.append(node('h3', '', state.ideas.length ? 'No ideas match these filters yet' : 'Your ideas will show up here'), node('p', '', state.ideas.length
      ? 'Your person and draft are still here. Clear a filter or widen the price range to see more.'
      : 'Add a few details above to shape suggestions around this person. Your draft stays saved while you explore.'));
    if (state.ideas.length) empty.append(button('Clear filters', () => actions.refine({ ...DEFAULT_REFINEMENT }), 'primary-button'));
    container.append(empty); return;
  }
  const list = node('div', 'gift-grid'); list.setAttribute('aria-label', 'Gift ideas');
  for (const idea of filtered) {
    const card = node('article', 'gift-card');
    const top = node('div', 'gift-card-top'); top.append(node('span', 'family-tag', idea.family.replace('-', ' ')), node('span', 'price-band', formatBand(idea)));
    const name = node('h3', '', idea.title); const why = node('p', 'gift-reason', idea.reason);
    card.append(top, name, why);
    if (idea.matchedCues.length) {
      const cues = node('ul', 'cue-list'); cues.setAttribute('aria-label', 'Matched details');
      idea.matchedCues.forEach((cue) => cues.append(node('li', '', cue))); card.append(cues);
    }
    if (idea.activitySteps?.length) {
      const details = node('details', 'activity-details'); details.append(node('summary', '', idea.diyEligible ? 'What you could make or do' : 'What it involves'));
      const steps = node('ol'); idea.activitySteps.forEach((step) => steps.append(node('li', '', step))); details.append(steps); card.append(details);
    }
    if (idea.sustainabilityBasis) card.append(node('p', 'sustainability-note', `Lower-waste angle: ${idea.sustainabilityBasis}`));
    const actionsRow = node('div', 'gift-actions');
    const saved = state.shortlistedIds.has(idea.id);
    const star = button(saved ? '★ Saved' : '☆ Save idea', () => actions.star(idea), 'gift-action star-action'); star.setAttribute('aria-pressed', String(saved));
    actionsRow.append(star);
    if (actions.suggestGroup) actionsRow.append(button('Suggest to group', () => actions.suggestGroup?.(idea), 'gift-action'));
    if (state.shared && actions.vote) {
      const currentVote = state.votes?.[idea.id] ?? 0;
      const vote = button(currentVote > 0 ? `✓ Group vote (${currentVote})` : 'Vote for this', () => actions.vote?.(idea.id, currentVote > 0 ? 0 : 1), 'gift-action vote-action');
      vote.setAttribute('aria-pressed', String(currentVote > 0)); actionsRow.append(vote);
    }
    card.append(actionsRow); list.append(card);
  }
  container.append(list);
  container.append(node('p', 'rough-price-note', 'Price ranges are rough estimates. Please check availability yourself.'));
}
