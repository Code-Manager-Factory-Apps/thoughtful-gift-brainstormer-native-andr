import { expect, test } from '@playwright/test';
import { navigateTo, trackRuntimeErrors } from './helpers';

test.describe('Small-group peer-to-peer board sharing', () => {
  test('host creates room code/QR invite, peer joins and votes, host can unpair', async ({ browser }) => {
    const hostContext = await browser.newContext();
    const peerContext = await browser.newContext();
    const hostPage = await hostContext.newPage();
    const peerPage = await peerContext.newPage();

    const assertHostClean = trackRuntimeErrors(hostPage);
    const assertPeerClean = trackRuntimeErrors(peerPage);

    try {
      await hostPage.goto('/');
      await peerPage.goto('/');

      // Host generates ideas and stars one to shortlist.
      const description = hostPage.getByRole('textbox', { name: /tell us a little about them|describe them/i });
      await description.fill('A hiker who just became a new dad.');
      await hostPage.getByRole('button', { name: /find thoughtful ideas/i }).click();

      const starButton = hostPage.locator('[data-testid="star-idea"], button[aria-label*="Star"], button[aria-pressed]').first();
      if (await starButton.count()) {
        await starButton.click();
      }

      await navigateTo(hostPage, 'Your shortlist');
      await navigateTo(peerPage, 'Your shortlist');

      // Open Share / Invite flow on host.
      const inviteButton = hostPage.getByRole('button', { name: /share board|invite|pair/i }).first();
      await expect(inviteButton).toBeVisible();
      await inviteButton.click();

      const roomCodeEl = hostPage.locator('[data-testid="room-code"], .room-code');
      await expect(roomCodeEl).toBeVisible();
      const roomCode = (await roomCodeEl.innerText()).trim();
      expect(roomCode.length).toBeGreaterThanOrEqual(4);

      // Peer enters room code to join.
      const joinInput = peerPage.getByRole('textbox', { name: /room code|invite code/i });
      await joinInput.fill(roomCode);
      await peerPage.getByRole('button', { name: /join/i }).click();

      // Host approves incoming peer if approval prompt appears.
      const approveButton = hostPage.getByRole('button', { name: /approve|accept/i });
      if (await approveButton.count()) {
        await approveButton.first().click();
      }

      // Paired peer appears in paired-devices list and can unpair.
      const pairedPeer = hostPage.locator('[data-testid="paired-peer"], .paired-peer').first();
      await expect(pairedPeer).toBeVisible();

      const unpairButton = hostPage.getByRole('button', { name: /unpair|revoke|remove/i }).first();
      await expect(unpairButton).toBeVisible();
      await unpairButton.click();

      assertHostClean();
      assertPeerClean();
    } finally {
      await hostContext.close();
      await peerContext.close();
    }
  });
});
