import { test, expect } from '@playwright/test';

test('reads page state without patching it', async ({ page }) => {
  await page.goto('/fixed');
  await page.evaluate(() => document.title);
  const hidden = await page.evaluate(() => document.querySelector<HTMLElement>('#menu')!.hidden);
  expect(hidden).toBe(true);
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
