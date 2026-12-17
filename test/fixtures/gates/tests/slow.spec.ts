import { test, expect } from '@playwright/test';

// Hangs far longer than the per-run timeout used by the integration tests.
test('slow menu', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
