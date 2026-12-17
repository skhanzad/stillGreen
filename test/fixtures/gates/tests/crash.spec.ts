import { test, expect } from '@playwright/test';

// Simulates an unrelated infrastructure crash that only happens during replays,
// before the removed statement is reached.
test('menu with unrelated replay crash', async ({ page }) => {
  await page.goto('/');
  if (process.env.PW_AUDIT_PHASE === 'replay') throw new Error('simulated: database container unavailable');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
