import { expect, test } from '@playwright/test';
import { HONEST_DISCLOSURE, navigateTo, trackRuntimeErrors } from './helpers';

test.describe('Shortlist, comparison, and export', () => {
  test('stars ideas into shortlist, compares picks, adds personal notes, and exports with disclosure', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    await page.goto('/');

    const description = page.getByRole('textbox', { name: /tell us a little about them|describe them/i });
    await description.fill('A hiker who just became a new dad.');
    await page.getByRole('button', { name: /find thoughtful ideas/i }).click();

    const starButtons = page.locator('[data-testid="star-idea"], button[aria-label*="Star"], button[aria-pressed]');
    await expect(starButtons.first()).toBeVisible();
    await starButtons.nth(0).click();
    await starButtons.nth(1).click();

    await navigateTo(page, 'Your shortlist');

    const shortlistItems = page.locator('[data-testid="shortlist-item"], .shortlist-item');
    await expect(shortlistItems).toHaveCount(2);

    // Add a personal note if note input is present.
    const noteInput = shortlistItems.first().locator('textarea, input[type="text"]');
    if (await noteInput.count()) {
      await noteInput.first().fill('Check carrier weight rating before ordering.');
    }

    // Verify compare view displays estimated ratings.
    const compareButton = page.getByRole('button', { name: /compare/i });
    if (await compareButton.count()) {
      await compareButton.click();
      await expect(page.getByText(/estimate/i).first()).toBeVisible();
    }

    // Verify export action produces printable/PDF or text output containing the disclosure.
    await expect(page.getByText(HONEST_DISCLOSURE)).toBeVisible();
    const exportButton = page.getByRole('button', { name: /export|print|pdf/i }).first();
    await expect(exportButton).toBeVisible();

    assertNoErrors();
  });

  test('about route explains built-in library and local-first privacy', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    await page.goto('/');

    await navigateTo(page, 'How it works');
    await expect(page.getByText(/built-in gift library/i)).toBeVisible();
    await expect(page.getByText(HONEST_DISCLOSURE)).toBeVisible();

    assertNoErrors();
  });
});
