import type { ShortlistEntry } from '../contracts';
import { comparisonRating, formatBand } from '../results/selection';
import { comparisonIdsAreValid } from './selectionStore';
import './shortlist.css';

export interface ShortlistState {
  entries: readonly ShortlistEntry[];
  compareIds: readonly string[];
  shared: boolean;
  voterId?: string;
  votes?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}
export interface ShortlistActions {
  note(ideaId: string, value: string): void;
  remove(ideaId: string): void;
  compare(ids: string[]): void;
  vote?(ideaId: string, value: number): void;
}
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const item = document.createElement(tag); if (cls) item.className = cls; if (text !== undefined) item.textContent = text; return item;
};
const actionButton = (text: string, fn: () => void, cls = 'shortlist-action'): HTMLButtonElement => {
  const item = el('button', cls, text); item.type = 'button'; item.addEventListener('click', fn); return item;
};
const voteSum = (votes: Readonly<Record<string, number>> | undefined): number => Object.values(votes ?? {}).reduce((sum, vote) => sum + vote, 0);

export function renderShortlist(container: HTMLElement, state: ShortlistState, actions: ShortlistActions): void {
  container.replaceChildren();
  const toolbar = el('div', 'shortlist-toolbar');
  const heading = el('h2', '', 'Your saved ideas'); heading.id = 'shortlist-heading'; heading.tabIndex = -1;
  const valid = comparisonIdsAreValid(state.compareIds);
  const compareButton = actionButton(valid ? `Compare ${state.compareIds.length} ideas` : 'Choose 2 or 3 to compare', () => actions.compare([...state.compareIds]), 'compare-button');
  compareButton.disabled = !valid;
  toolbar.append(heading, compareButton); container.append(toolbar);
  container.append(el('p', 'compare-hint', `${state.compareIds.length} selected. Select two or three ideas; selecting a fourth rotates out the oldest choice.`));

  if (!state.entries.length) {
    const empty = el('section', 'shortlist-empty'); empty.setAttribute('role', 'status');
    empty.append(el('h3', '', 'No saved ideas yet'), el('p', '', 'Your person and draft are still here. Star an idea when it feels like a good fit, and it will stay saved even after you regenerate suggestions.'));
    container.append(empty); return;
  }
  const grid = el('div', 'shortlist-grid');
  for (const entry of state.entries) {
    const idea = entry.idea; const card = el('article', 'shortlist-card');
    const compareLabel = el('label', 'compare-check'); const check = el('input'); check.type = 'checkbox'; check.checked = state.compareIds.includes(idea.id); check.setAttribute('aria-label', `Select ${idea.title} for comparison`);
    check.addEventListener('change', () => actions.compare(check.checked ? [...state.compareIds.filter((id) => id !== idea.id), idea.id].slice(-3) : state.compareIds.filter((id) => id !== idea.id)));
    compareLabel.append(check, el('span', '', 'Compare')); card.append(compareLabel);
    card.append(el('span', 'family-tag', idea.family.replace('-', ' ')), el('h3', '', idea.title), el('p', 'shortlist-reason', idea.reason));
    if (idea.matchedCues.length) card.append(el('p', 'shortlist-cues', `Matched: ${idea.matchedCues.join(' · ')}`));
    card.append(el('p', 'shortlist-price', `Estimated ${formatBand(idea)}`));
    const noteLabel = el('label', 'note-label', 'Your note');
    const note = el('textarea', 'personal-note'); note.rows = 2; note.maxLength = 500; note.value = entry.personalNote; note.placeholder = 'Why this one feels right…';
    note.addEventListener('change', () => actions.note(idea.id, note.value)); noteLabel.append(note); card.append(noteLabel);
    if (state.shared && actions.vote) {
      const current = state.votes?.[idea.id]?.[state.voterId ?? ''] ?? 0;
      const total = voteSum(state.votes?.[idea.id]); const voteRow = el('div', 'shortlist-vote-row');
      voteRow.append(el('span', 'vote-total', `${total} group ${Math.abs(total) === 1 ? 'vote' : 'votes'}`));
      voteRow.append(actionButton(current > 1 ? '✓ Upvoted' : 'Vote up', () => actions.vote?.(idea.id, current > 0 ? 0 : 1), `shortlist-action vote-button${current > 0 ? ' is-active' : ''}`));
      voteRow.append(actionButton(current < 0 ? '✓ Downvoted' : 'Vote down', () => actions.vote?.(idea.id, current < 0 ? 0 : -1), `shortlist-action vote-button${current < 0 ? ' is-active' : ''}`));
      card.append(voteRow);
    }
    card.append(actionButton('Remove from shortlist', () => actions.remove(idea.id), 'shortlist-action remove-action'));
    grid.append(card);
  }
  container.append(grid);
  if (valid) container.append(compareTable(state));
}

function compareTable(state: ShortlistState): HTMLElement {
  const section = el('section', 'compare-section'); section.setAttribute('aria-labelledby', 'compare-title');
  section.append(el('h2', '', 'Side by side')); const title = section.querySelector('h2'); if (title) title.id = 'compare-title';
  section.append(el('p', 'compare-disclaimer', 'These are reasoned estimates from the entered details, not a definitive score.'));
  const scroller = el('div', 'compare-scroll'); scroller.setAttribute('role', 'region'); scroller.setAttribute('aria-label', 'Side by side gift comparison'); scroller.tabIndex = 0;
  const table = el('table', 'compare-table');
  const head = el('thead'); const headingRow = el('tr'); headingRow.append(el('th', '', 'Consideration'));
  const entries = state.entries.filter((entry) => state.compareIds.includes(entry.idea.id));
  entries.forEach((entry) => headingRow.append(el('th', '', entry.idea.title)));
  head.append(headingRow); table.append(head);
  const body = el('tbody');
  const rows: Array<[string, (entry: ShortlistEntry) => string]> = [
    ['Thoughtfulness · estimate', (entry) => { const rating = comparisonRating(entry.idea, 'thoughtfulness'); return `${rating.score}/5 — ${rating.explanation}`; }],
    ['Practicality · estimate', (entry) => { const rating = comparisonRating(entry.idea, 'practicality'); return `${rating.score}/5 — ${rating.explanation}`; }],
    ['Estimated cost', (entry) => formatBand(entry.idea)],
    ['Why it fits', (entry) => entry.idea.reason],
    ['Your note', (entry) => entry.personalNote || 'No note added'],
  ];
  rows.forEach(([label, value]) => { const row = el('tr'); row.append(el('th', '', label)); entries.forEach((entry) => row.append(el('td', '', value(entry)))); body.append(row); });
  table.append(body); scroller.append(table); section.append(scroller); return section;
}
