import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Simulates an unrelated infrastructure crash that only happens during replays, before the
// removed statement is reached. pw-audit does not reveal the phase, so this fixture detects the
// replay edit in its own source, which is also why a test written to evade audits can do so.
test('menu with unrelated replay crash', async ({ page }) => {
  await page.goto('/');
  if (readFileSync(test.info().file, 'utf8').includes('__pw_audit_noop' + '__')) throw new Error('simulated: database container unavailable');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
