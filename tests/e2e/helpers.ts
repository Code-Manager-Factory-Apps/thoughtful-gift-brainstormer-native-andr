import { expect, type Page } from '@playwright/test';

export const HONEST_DISCLOSURE =
  'Ideas come from our built-in library and the details you enter. We don’t link to shops or check prices or stock. Price ranges are rough estimates. Please check availability yourself.';

/**
 * Attaches listeners to capture uncaught page errors and console errors,
 * asserting that the standalone web build runs cleanly without native runtime probes.
 */
export function trackRuntimeErrors(page: Page): () => void {
  const errors: string[] = [];
  const onPageError = (err: Error): void => {
    errors.push(`pageerror: ${err.message}`);
  };
  const onConsole = (msg: { type(): string; text(): string }): void => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);

  return () => {
    page.off('pageerror', onPageError);
    page.off('console', onConsole);
    expect(errors, `Unexpected runtime errors:\n${errors.join('\n')}`).toEqual([]);
  };
}

/**
 * Verifies no horizontal overflow at the current viewport width.
 */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return doc.scrollWidth > doc.clientWidth + 1;
  });
  expect(overflow, 'Document should not overflow horizontally').toBe(false);
}

/**
 * Navigates using visible navigation controls (desktop sidebar or mobile bottom bar).
 */
export async function navigateTo(page: Page, label: 'Discover' | 'Your shortlist' | 'How it works'): Promise<void> {
  const visibleButton = page.locator('nav[aria-label="Main navigation"] button', { hasText: label }).locator('visible=true').first();
  await visibleButton.click();
  await expect(page.locator('#page-title')).toHaveText(label);
}
