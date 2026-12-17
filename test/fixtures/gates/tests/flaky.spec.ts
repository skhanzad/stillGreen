import { test, expect } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Simulates a flaky baseline deterministically: every second run of this test fails.
// The counter lives in a directory the gate test passes with `--pass-env FLAKY_STATE_DIR`
// (pw-audit never tells a test whether it is a baseline or a replay).
test('flaky menu', async ({ page }) => {
  const counter = join(process.env.FLAKY_STATE_DIR ?? '.', 'flaky-runs');
  const runs = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
  writeFileSync(counter, String(runs));
  await page.goto('/');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  expect(runs % 2 === 0, 'simulated flake').toBe(false);
  await expect(page.getByRole('menu')).toBeVisible();
});
