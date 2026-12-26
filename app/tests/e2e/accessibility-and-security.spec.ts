import { expect, test } from '@playwright/test';
import { expectNoHorizontalOverflow, navigateTo, trackRuntimeErrors } from './helpers';

test.describe('Accessibility and security hardening', () => {
  test('supports 320px viewport and keyboard navigation without horizontal overflow', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    await page.goto('/');

    await expectNoHorizontalOverflow(page);

    // Semantic landmarks and live region.
    await expect(page.locator('main#main-content')).toBeVisible();
    await expect(page.locator('#live-feedback[aria-live="polite"]')).toBeAttached();

    // Active navigation item carries aria-current="page".
    const activeNav = page.locator('nav[aria-label="Main navigation"] button[aria-current="page"]').locator('visible=true');
    await expect(activeNav).toHaveCount(1);

    // Keyboard Tab reaches form controls cleanly.
    await page.keyboard.press('Tab');
    const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
    expect(['A', 'BUTTON', 'TEXTAREA', 'INPUT']).toContain(focusedTag);

    await navigateTo(page, 'Your shortlist');
    await expectNoHorizontalOverflow(page);

    await navigateTo(page, 'How it works');
    await expectNoHorizontalOverflow(page);

    assertNoErrors();
  });

  test('renders untrusted HTML/script payloads as plain text and makes zero third-party network calls', async ({ page }) => {
    const assertNoErrors = trackRuntimeErrors(page);
    const externalRequests: string[] = [];

    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.protocol !== 'data:' && url.protocol !== 'blob:') {
        externalRequests.push(req.url());
      }
    });

    await page.goto('/');

    const payload = '<img src=x onerror="window.__xssTriggered=true"><script>window.__xssTriggered=true</script>';
    const description = page.getByRole('textbox', { name: /tell us a little about them|describe them/i });
    await description.fill(payload);
    await page.getByRole('button', { name: /find thoughtful ideas/i }).click();

    const xssTriggered = await page.evaluate(() => Boolean((window as unknown as { __xssTriggered?: boolean }).__xssTriggered));
    expect(xssTriggered).toBe(false);
    expect(externalRequests, 'App must not make external/third-party requests').toEqual([]);

    assertNoErrors();
  });
});
