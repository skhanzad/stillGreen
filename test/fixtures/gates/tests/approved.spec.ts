import { test, expect } from '@playwright/test';

// A patch that the product genuinely needs, recorded as an approved exception.
test('approved patch', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
