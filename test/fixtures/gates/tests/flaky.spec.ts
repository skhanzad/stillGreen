import { test, expect } from '@playwright/test';

// Simulates a flaky baseline deterministically: the second baseline attempt fails.
test('flaky menu', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  expect(process.env.PW_AUDIT_PHASE === 'baseline' && process.env.PW_AUDIT_ATTEMPT === '2', 'simulated flake').toBe(false);
  await expect(page.getByRole('menu')).toBeVisible();
});
