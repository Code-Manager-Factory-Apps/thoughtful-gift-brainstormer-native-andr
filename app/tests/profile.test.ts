import type { PersonProfile, StorageAdapter } from '../src/contracts';
import { mountProfileForm } from '../src/profile/profile';

/** Browser-run acceptance checks; accepts the page document so the repo needs no test framework dependency. */
export async function runProfileAcceptanceTests(document: Document): Promise<void> {
  const host = document.createElement('div');
  document.body.append(host);
  const saved = new Map<string, string>();
  const storage: StorageAdapter = {
    async get(key) { return saved.get(key); },
    async set(key, value) { saved.set(key, value); },
    async remove(key) { saved.delete(key); },
    subscribe() { return () => undefined; },
  };
  let generated: PersonProfile | undefined;
  const handle = mountProfileForm(host, { storage, onGenerate: (profile) => { generated = profile; } });
  const field = <T extends HTMLElement>(name: string): T => {
    const node = host.querySelector<T>(`[name="${name}"]`);
    if (!node) throw new Error(`Missing profile field ${name}`);
    return node;
  };
  const click = (label: string): void => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === label);
    if (!button) throw new Error(`Missing button ${label}`);
    button.click();
  };
  const check = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };

  const description = field<HTMLTextAreaElement>('description');
  description.value = 'A hiker who just became a new dad.';
  description.dispatchEvent(new Event('input', { bubbles: true }));
  const amount = field<HTMLInputElement>('budget');
  amount.value = '0';
  amount.dispatchEvent(new Event('input', { bubbles: true }));
  const form = host.querySelector('form');
  if (!form) throw new Error('Profile form was not mounted');
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  check(host.querySelector('[role="alert"]')?.textContent?.includes('£1 to £1,000'), 'Invalid amounts should explain the allowed budget.');
  amount.value = '60';
  amount.dispatchEvent(new Event('input', { bubbles: true }));
  field<HTMLSelectElement>('occasion').value = 'new-baby';
  field<HTMLSelectElement>('occasion').dispatchEvent(new Event('change', { bubbles: true }));
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  check(generated?.maximumBudgetPence === 6000, '£60 must be converted to 6000 pence.');
  check(generated?.interests.includes('Hiking'), 'The hiker sentence should identify hiking.');
  check(generated?.lifeEvents.includes('New baby'), 'The new dad sentence should identify the new baby event.');
  check(generated?.occasion === 'new-baby', 'The selected occasion should be saved.');
  await Promise.resolve();
  check(saved.size === 1, 'Submitting should save an editable draft.');

  handle.destroy();
  generated = undefined;
  const returned = mountProfileForm(host, { storage, onGenerate: (profile) => { generated = profile; } });
  await Promise.resolve();
  check(field<HTMLTextAreaElement>('description').value === 'A hiker who just became a new dad.', 'Returning should restore the saved description.');
  check(field<HTMLInputElement>('budget').value === '60', 'Returning should restore the £60 budget.');
  field<HTMLTextAreaElement>('description').value += ' Loves campfires.';
  field<HTMLTextAreaElement>('description').dispatchEvent(new Event('input', { bubbles: true }));
  await Promise.resolve();
  check(saved.values().next().value?.includes('campfires'), 'The saved draft should remain editable.');

  click('Try the hiker example');
  check(field<HTMLTextAreaElement>('description').value === 'A hiker who just became a new dad.', 'The example should be available on demand.');
  click('Clear all details');
  check(field<HTMLTextAreaElement>('description').value === '', 'Clearing the example must clear its description.');
  check(field<HTMLInputElement>('budget').value === '60', 'Clearing should restore the default budget.');
  await Promise.resolve();
  check(saved.size === 0, 'Clearing the example must remove the saved example data.');
  returned.destroy();
  host.remove();
}
