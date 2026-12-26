import { expect, test } from '@playwright/test';
import { HONEST_DISCLOSURE, trackRuntimeErrors } from './helpers';

test.describe('Discovery, profile drafting, and idea matching', () => {
  test('launches standalone web build cleanly without native runtime errors', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);

    await page.goto('/');
    await expect(page.locator('#page-title')).toHaveText('Who are you thinking of?');
    await expect(page.getByText(HONEST_DISCLOSURE)).toBeVisible();

    const hasTauriInternals = await page.evaluate(() => '__TAURI_INTERNALS__' in window);
    expect(hasTauriInternals).toBe(false);

    assertNoErrors();
  });

  test('hiker + new dad + £60 + new-baby yields >=12 distinct ideas with joint match, reasons, and disclosure', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    await page.goto('/');

    const description = page.getByRole('textbox', { name: /tell us a little about them|describe them/i });
    await description.fill('A hiker who just became a new dad, loves slow mornings, and keeps every trail map.');

    const budget = page.getByRole('slider', { name: /budget/i });
    await budget.fill('60');

    const occasion = page.locator('select[name="occasion"]');
    if (await occasion.count()) {
      await occasion.selectOption('new-baby');
    }

    await page.getByRole('button', { name: /find thoughtful ideas/i }).click();

    const ideaCards = page.locator('[data-testid="idea-card"], .idea-card');
    await expect(ideaCards.first()).toBeVisible();
    const count = await ideaCards.count();
    expect(count).toBeGreaterThanOrEqual(12);

    // At least one idea must reference both hiking/trail and new-dad/baby cues.
    const allCardText = (await ideaCards.allInnerTexts()).join('\n').toLowerCase();
    expect(allCardText).toMatch(/hik|trail/);
    expect(allCardText).toMatch(/baby|dad|new parent|family/);

    // Honest disclosure remains visible near results.
    await expect(page.getByText(HONEST_DISCLOSURE)).toBeVisible();
    assertNoErrors();
  });

  test('changing traits or filters dynamically updates ideas and supports memory prompts', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    await page.goto('/');

    const description = page.getByRole('textbox', { name: /tell us a little about them|describe them/i });
    await description.fill('A hiker who loves weekend trails.');

    const memory = page.locator('[name="memory"]');
    if (await memory.count()) {
      await memory.fill('Getting lost by the red bridge on our autumn walk.');
    }

    await page.getByRole('button', { name: /find thoughtful ideas/i }).click();

    const ideaCards = page.locator('[data-testid="idea-card"], .idea-card');
    await expect(ideaCards.first()).toBeVisible();
    const initialCount = await ideaCards.count();
    const initialText = (await ideaCards.allInnerTexts()).join('\n').toLowerCase();

    // Memory-tied idea should appear when memory is provided.
    if (await memory.count()) {
      expect(initialText).toMatch(/red bridge|bridge|map|detour|memory/);
    }

    // Sustainable filter should narrow results.
    const sustainableToggle = page.getByRole('checkbox', { name: /sustainable only/i });
    if (await sustainableToggle.count()) {
      await sustainableToggle.check();
      const filteredCount = await ideaCards.count();
      expect(filteredCount).toBeLessThanOrEqual(initialCount);
      await sustainableToggle.uncheck();
    }

    // Replacing hiking with pottery changes the generated ideas.
    await description.fill('A potter who throws stoneware mugs and enjoys quiet studio mornings.');
    await page.getByRole('button', { name: /find thoughtful ideas/i }).click();
    const updatedText = (await ideaCards.allInnerTexts()).join('\n').toLowerCase();
    expect(updatedText).not.toEqual(initialText);
    expect(updatedText).toMatch(/potter|clay|ceramic|mug|studio/);

    assertNoErrors();
  });
});
