import type { PersonProfile, StorageAdapter } from '../contracts';
import './profile.css';

const DRAFT_KEY = 'kindred.profile-draft.v1';
const EXAMPLE: PersonProfile = {
  id: 'example-hiker-new-dad',
  description: 'A hiker who just became a new dad.',
  relationship: 'Friend',
  interests: ['Hiking'],
  traits: [],
  lifeEvents: ['New baby'],
  memory: '',
  exclusions: [],
  occasion: 'New baby',
  maximumBudgetPence: 6000,
};

export interface ProfileFormOptions {
  storage: StorageAdapter;
  onGenerate(profile: PersonProfile): void;
  initialProfile?: PersonProfile;
}

export interface ProfileFormHandle {
  destroy(): void;
  clear(): void;
  loadExample(): void;
  getProfile(): PersonProfile | undefined;
}

type FieldName = 'description' | 'relationship' | 'interests' | 'traits' | 'lifeEvents' | 'memory' | 'possessions' | 'dislikes' | 'occasion' | 'budget';

const splitItems = (value: string): string[] => value.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);
const profileId = (): string => globalThis.crypto?.randomUUID?.() ?? `profile-${Date.now().toString(36)}`;

/** Adds an accessible guided profile form to a host element. Drafts are stored through the injected local adapter. */
export function mountProfileForm(host: HTMLElement, options: ProfileFormOptions): ProfileFormHandle {
  const form = document.createElement('form');
  form.className = 'profile-form';
  const fields = new Map<FieldName, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  let latest: PersonProfile | undefined;
  let saveRevision = 0;
  let disposed = false;

  const makeField = (name: FieldName, title: string, hint: string, multiline = false): HTMLElement => {
    const wrap = document.createElement('div');
    wrap.className = 'profile-field';
    const label = document.createElement('label');
    label.className = 'profile-label';
    label.textContent = title;
    const id = `profile-${name}`;
    label.htmlFor = id;
    const input = multiline ? document.createElement('textarea') : document.createElement('input');
    input.id = id;
    input.name = name;
    input.className = 'profile-control';
    input.setAttribute('aria-describedby', `${id}-hint`);
    if (multiline) (input as HTMLTextAreaElement).rows = name === 'description' ? 3 : 2;
    else (input as HTMLInputElement).type = 'text';
    const help = document.createElement('span');
    help.id = `${id}-hint`;
    help.className = 'profile-hint';
    help.textContent = hint;
    wrap.append(label, input, help);
    fields.set(name, input);
    input.addEventListener('input', () => { void saveDraft(); });
    return wrap;
  };

  const heading = document.createElement('h2');
  heading.className = 'profile-section-title';
  heading.textContent = 'A few details that make them them';
  const intro = document.createElement('p');
  intro.className = 'profile-intro';
  intro.textContent = 'Write one sentence or fill in any prompts you like. You can skip the rest.';
  const description = makeField('description', 'Describe them in your own words', 'For example: “A hiker who just became a new dad.”', true);
  (fields.get('description') as HTMLTextAreaElement).maxLength = 1000;
  const exampleActions = document.createElement('div');
  exampleActions.className = 'profile-example-actions';
  const exampleButton = document.createElement('button');
  exampleButton.type = 'button';
  exampleButton.className = 'profile-text-button';
  exampleButton.textContent = 'Try the hiker example';
  const clearButton = document.createElement('button');
  clearButton.type = 'button';
  clearButton.className = 'profile-text-button';
  clearButton.textContent = 'Clear all details';
  exampleActions.append(exampleButton, clearButton);

  const promptGrid = document.createElement('div');
  promptGrid.className = 'profile-prompt-grid';
  promptGrid.append(
    makeField('relationship', 'Who are they to you?', 'Friend, partner, sibling…'),
    makeField('interests', 'Interests and hobbies', 'Separate a few with commas.'),
    makeField('traits', 'What are they like?', 'Curious, practical, playful…'),
    makeField('lifeEvents', 'Big moments or changes', 'New baby, moving house, retirement…'),
    makeField('memory', 'A memory you share', 'A small detail can make a gift feel personal.', true),
    makeField('possessions', 'Things they already have', 'This helps avoid repeats.'),
    makeField('dislikes', 'Things they dislike or do not want', 'Leave blank if nothing comes to mind.'),
  );

  const occasionWrap = document.createElement('div');
  occasionWrap.className = 'profile-field';
  const occasionLabel = document.createElement('label');
  occasionLabel.className = 'profile-label';
  occasionLabel.htmlFor = 'profile-occasion';
  occasionLabel.textContent = 'What is the occasion?';
  const occasion = document.createElement('select');
  occasion.id = 'profile-occasion';
  occasion.name = 'occasion';
  occasion.className = 'profile-control';
  for (const [value, label] of [['', 'Choose an occasion (optional)'], ['birthday', 'Birthday'], ['new-baby', 'New baby'], ['moving', 'Moving house'], ['retirement', 'Retirement'], ['thank-you', 'Thank you'], ['just-because', 'Just because'], ['other', 'Another occasion']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    occasion.append(option);
  }
  fields.set('occasion', occasion);
  occasion.addEventListener('change', () => { void saveDraft(); });
  occasionWrap.append(occasionLabel, occasion);
  promptGrid.append(occasionWrap);

  const budgetWrap = document.createElement('section');
  budgetWrap.className = 'profile-budget';
  budgetWrap.setAttribute('aria-labelledby', 'profile-budget-label');
  const budgetLabel = document.createElement('label');
  budgetLabel.id = 'profile-budget-label';
  budgetLabel.htmlFor = 'profile-budget-slider';
  budgetLabel.className = 'profile-label';
  budgetLabel.textContent = 'Maximum budget (GBP)';
  const budgetRow = document.createElement('div');
  budgetRow.className = 'profile-budget-row';
  const currency = document.createElement('span');
  currency.className = 'profile-currency';
  currency.textContent = '£';
  const slider = document.createElement('input');
  slider.type = 'range'; slider.id = 'profile-budget-slider'; slider.min = '1'; slider.max = '1000'; slider.step = '1'; slider.value = '60';
  slider.className = 'profile-budget-slider'; slider.setAttribute('aria-label', 'Maximum budget in pounds');
  const amount = document.createElement('input');
  amount.type = 'number'; amount.id = 'profile-budget-number'; amount.name = 'budget'; amount.min = '1'; amount.max = '1000'; amount.step = '1'; amount.value = '60';
  amount.className = 'profile-control profile-budget-number'; amount.setAttribute('aria-label', 'Maximum budget in pounds');
  fields.set('budget', amount);
  slider.addEventListener('input', () => { amount.value = slider.value; amount.setCustomValidity(''); void saveDraft(); });
  amount.addEventListener('input', () => {
    const n = Number(amount.value);
    amount.setCustomValidity('');
    if (amount.value !== '' && Number.isFinite(n) && n >= 1 && n <= 1000) slider.value = String(n);
    void saveDraft();
  });
  const budgetHint = document.createElement('span');
  budgetHint.className = 'profile-hint';
  budgetHint.id = 'profile-budget-hint';
  budgetHint.textContent = 'Use the slider or type a whole-pound amount from £1 to £1,000.';
  amount.setAttribute('aria-describedby', budgetHint.id);
  budgetRow.append(currency, slider, amount);

  const error = document.createElement('p');
  error.className = 'profile-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const submit = document.createElement('button');
  submit.type = 'submit'; submit.className = 'profile-submit'; submit.textContent = 'Find thoughtful ideas';
  form.append(heading, intro, description, exampleActions, promptGrid, budgetWrap);
  budgetWrap.append(budgetLabel, budgetRow, budgetHint);
  form.append(error, submit);
  host.replaceChildren(form);

  function values(): PersonProfile | undefined {
    const rawAmount = amount.value.trim();
    const pounds = Number(rawAmount);
    const validBudget = rawAmount !== '' && Number.isInteger(pounds) && pounds >= 1 && pounds <= 1000;
    amount.setCustomValidity(validBudget ? '' : 'Enter a whole-pound budget from £1 to £1,000.');
    if (!validBudget) return undefined;
    const read = (name: FieldName): string => fields.get(name)?.value.trim() ?? '';
    const events = splitItems(read('lifeEvents'));
    const interestItems = splitItems(read('interests'));
    const fullDescription = read('description');
    const parsed = inferCues(fullDescription);
    return {
      id: latest?.id ?? profileId(), description: fullDescription,
      relationship: read('relationship') || parsed.relationship,
      interests: [...new Set([...interestItems, ...parsed.interests])],
      traits: splitItems(read('traits')),
      lifeEvents: [...new Set([...events, ...parsed.lifeEvents])],
      memory: read('memory'),
      exclusions: [...splitItems(read('possessions')).map((item) => `Already has: ${item}`), ...splitItems(read('dislikes'))],
      occasion: read('occasion') || events[0] || parsed.lifeEvents[0] || '',
      maximumBudgetPence: pounds * 100,
    };
  }

  async function saveDraft(): Promise<void> {
    if (disposed) return;
    const revision = ++saveRevision;
    const profile = values();
    if (!profile) return;
    latest = profile;
    try { await options.storage.set(DRAFT_KEY, JSON.stringify(profile)); }
    catch { if (revision === saveRevision) { error.hidden = false; error.textContent = 'Your draft could not be saved on this device. Keep this page open while you finish.'; } }
  }

  function apply(profile: PersonProfile): void {
    latest = profile;
    fields.get('description')!.value = profile.description;
    fields.get('relationship')!.value = profile.relationship;
    fields.get('interests')!.value = profile.interests.join(', ');
    fields.get('traits')!.value = profile.traits.join(', ');
    fields.get('lifeEvents')!.value = profile.lifeEvents.join(', ');
    fields.get('memory')!.value = profile.memory;
    fields.get('possessions')!.value = profile.exclusions.filter((item) => item.startsWith('Already has: ')).map((item) => item.slice(13)).join(', ');
    fields.get('dislikes')!.value = profile.exclusions.filter((item) => !item.startsWith('Already has: ')).join(', ');
    fields.get('occasion')!.value = profile.occasion;
    const pounds = profile.maximumBudgetPence / 100;
    amount.value = String(pounds);
    slider.value = String(Math.max(1, Math.min(1000, pounds)));
    error.hidden = true;
  }

  function clear(): void {
    latest = undefined;
    for (const [name, field] of fields) field.value = name === 'budget' ? '60' : '';
    slider.value = '60';
    error.hidden = true;
    void options.storage.remove(DRAFT_KEY).catch(() => {
      error.hidden = false; error.textContent = 'The saved draft could not be cleared. Try again.';
    });
  }

  exampleButton.addEventListener('click', () => { apply(EXAMPLE); void saveDraft(); });
  clearButton.addEventListener('click', clear);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const profile = values();
    if (!profile) {
      error.hidden = false;
      error.textContent = 'Enter a whole-pound budget from £1 to £1,000 before generating ideas.';
      amount.focus(); amount.reportValidity(); return;
    }
    error.hidden = true;
    latest = profile;
    void saveDraft();
    options.onGenerate(profile);
  });

  const initial = options.initialProfile;
  if (initial) apply(initial);
  else void options.storage.get(DRAFT_KEY).then((serialized) => {
    if (disposed || !serialized) return;
    try {
      const parsed = JSON.parse(serialized) as PersonProfile;
      if (parsed && typeof parsed.description === 'string' && Number.isInteger(parsed.maximumBudgetPence)) apply(parsed);
    } catch { /* An unreadable old draft should not block starting a new profile. */ }
  }).catch(() => undefined);

  return { destroy: () => { disposed = true; }, clear, loadExample: () => { apply(EXAMPLE); void saveDraft(); }, getProfile: values };
}

function inferCues(description: string): Pick<PersonProfile, 'relationship' | 'interests' | 'lifeEvents'> {
  const text = description.toLowerCase();
  const interests: string[] = [];
  const lifeEvents: string[] = [];
  let relationship = '';
  if (/\bhik(?:er|ing)\b/.test(text)) interests.push('Hiking');
  if (/\bnew dad\b|\bbecame a dad\b|\bnew father\b/.test(text)) { relationship = 'Dad'; lifeEvents.push('New baby'); }
  if (/\bnew mum\b|\bnew mom\b|\bbecame a mum\b|\bbecame a mom\b/.test(text)) { relationship = 'Mum'; lifeEvents.push('New baby'); }
  return { relationship, interests, lifeEvents };
}
