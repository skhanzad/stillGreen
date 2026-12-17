import { test, expect } from '@playwright/test';

const variant = 'fast';

// The title is a template literal: Playwright lists "menu fast", the source says `menu ${variant}`.
// Its unsupported patch must still be attributed to it (matched by line, not by title).
test(`menu ${variant}`, async ({ page }) => {
  await page.goto('/');
  void page.evaluate(() => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible();
});
