import type { AppActions, RouteId } from './contracts';
import { createPlatformPorts } from './platform';
import './shell.css';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('App root is missing.');
const appRoot = root;

const ports = createPlatformPorts();
const routeTitles: Record<RouteId, string> = {
  discover: 'Discover',
  shortlist: 'Your shortlist',
  about: 'How it works',
};
let currentRoute: RouteId = 'discover';

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const actions: AppActions = {
  navigate(route) {
    if (route === currentRoute) return;
    currentRoute = route;
    history.pushState({ route }, '', `#${route}`);
    render();
  },
  announce(message) {
    const live = document.querySelector<HTMLElement>('#live-feedback');
    if (live) live.textContent = message;
  },
};

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function navButton(route: RouteId, symbol: string): HTMLButtonElement {
  const node = button('', 'nav-item', () => actions.navigate(route));
  node.setAttribute('aria-current', currentRoute === route ? 'page' : 'false');
  const icon = element('span', 'nav-symbol', symbol);
  icon.setAttribute('aria-hidden', 'true');
  node.append(icon, element('span', 'nav-label', routeTitles[route]));
  return node;
}

function disclosure(): HTMLElement {
  const note = element('aside', 'disclosure');
  note.setAttribute('aria-label', 'About gift ideas and prices');
  note.append(
    element('span', 'disclosure-mark', 'i'),
    element('p', '', 'Ideas come from our built-in library and the details you enter. We don’t link to shops or check prices or stock. Price ranges are rough estimates. Please check availability yourself.'),
  );
  return note;
}

function discoverPage(): HTMLElement {
  const page = element('section', 'page discover-page');
  page.setAttribute('aria-labelledby', 'page-title');
  const title = element('h1', '', 'Who are you thinking of?');
  title.id = 'page-title';
  title.tabIndex = -1;
  page.append(element('p', 'eyebrow', 'A little more personal'), title);
  const intro = element('p', 'page-intro', 'Start with what makes them them. A few details can lead to a gift that feels unmistakably theirs.');
  page.append(intro);

  const form = element('form', 'starter-form');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    actions.announce('Your notes are ready. Gift idea generation will appear here.');
    document.querySelector<HTMLElement>('#results-heading')?.focus();
  });
  const label = element('label', 'field-label', 'Tell us a little about them');
  label.htmlFor = 'person-description';
  const description = element('textarea', 'description-field');
  description.id = 'person-description';
  description.name = 'description';
  description.rows = 4;
  description.maxLength = 1000;
  description.placeholder = 'A hiker who just became a new dad, loves slow mornings, and keeps every trail map…';
  description.setAttribute('aria-describedby', 'description-hint');
  const hint = element('span', 'field-hint', 'Interests, shared memories, big moments, or things to avoid all help.');
  hint.id = 'description-hint';
  const budgetLine = element('div', 'budget-heading');
  const budgetLabel = element('label', 'field-label', 'Your budget');
  budgetLabel.htmlFor = 'budget';
  budgetLine.append(budgetLabel, element('span', 'budget-value', '£60'));
  const budget = element('input', 'budget-slider');
  budget.type = 'range';
  budget.id = 'budget';
  budget.name = 'budget';
  budget.min = '5';
  budget.max = '300';
  budget.step = '5';
  budget.value = '60';
  budget.addEventListener('input', () => {
    const value = budgetLine.querySelector('.budget-value');
    if (value) value.textContent = `£${budget.value}`;
  });
  const submit = button('Find thoughtful ideas', 'primary-button', () => undefined);
  submit.type = 'submit';
  form.append(label, description, hint, budgetLine, budget, submit);
  page.append(form);

  const results = element('section', 'results-panel');
  results.setAttribute('aria-labelledby', 'results-heading');
  const heading = element('h2', '', 'Your ideas will show up here');
  heading.id = 'results-heading';
  heading.tabIndex = -1;
  results.append(heading, element('p', '', 'Add a few details above to make the suggestions specific to this person.'), disclosure());
  page.append(results);
  return page;
}

function alternatePage(route: Exclude<RouteId, 'discover'>): HTMLElement {
  const page = element('section', 'page alternate-page');
  page.setAttribute('aria-labelledby', 'page-title');
  const h1 = element('h1', '', routeTitles[route]);
  h1.id = 'page-title';
  h1.tabIndex = -1;
  page.append(element('p', 'eyebrow', route === 'shortlist' ? 'Saved for later' : 'Thoughtful by design'), h1);
  if (route === 'shortlist') {
    page.append(element('p', 'page-intro', 'Ideas you star will be gathered here so you can compare and share your favourites.'), element('div', 'empty-card', 'No saved ideas yet. When an idea feels right, keep it close with the star button.'));
    page.append(disclosure());
  } else {
    page.append(element('p', 'page-intro', 'We use a small built-in gift library and the details you share to shape personal suggestions. Your notes stay on this device.'), disclosure());
  }
  return page;
}

function render(): void {
  appRoot.replaceChildren();
  const shell = element('div', 'app-shell');
  const sidebar = element('aside', 'sidebar');
  const brand = element('a', 'brand');
  brand.href = '#discover';
  brand.setAttribute('aria-label', 'Kindred home');
  brand.append(element('span', 'brand-mark', 'k'), element('span', 'brand-name', 'kindred'));
  brand.addEventListener('click', (event) => { event.preventDefault(); actions.navigate('discover'); });
  sidebar.append(brand);
  const nav = element('nav', 'primary-nav');
  nav.setAttribute('aria-label', 'Main navigation');
  nav.append(navButton('discover', '✳'), navButton('shortlist', '☆'), navButton('about', '·'));
  sidebar.append(nav, element('div', 'sidebar-footer', 'Made for the people you know best.'));

  const content = element('main', 'main-content');
  content.id = 'main-content';
  content.append(currentRoute === 'discover' ? discoverPage() : alternatePage(currentRoute));
  const mobileBar = element('nav', 'mobile-nav');
  mobileBar.setAttribute('aria-label', 'Main navigation');
  mobileBar.append(navButton('discover', '✳'), navButton('shortlist', '☆'), navButton('about', '·'));
  shell.append(sidebar, content, mobileBar);
  const live = element('div');
  live.id = 'live-feedback';
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');
  appRoot.append(shell);
  appRoot.append(live);
  content.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
}

window.addEventListener('popstate', () => {
  const route = location.hash.slice(1) as RouteId;
  currentRoute = route in routeTitles ? route : 'discover';
  render();
});

// Ports are initialized at startup so browser storage and sharing are available without Tauri.
void ports.storage;
const startupRoute = location.hash.slice(1) as RouteId;
if (startupRoute in routeTitles) currentRoute = startupRoute;
render();
