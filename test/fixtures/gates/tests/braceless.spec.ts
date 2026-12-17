import { test, expect } from '@playwright/test';

// The patch is the body of a braceless if/else: the replay edit must stay valid TypeScript.
test('braceless patch', async ({ page }) => {
  await page.goto('/');
  if (page.url().endsWith('/')) await page.evaluate(() => { document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; }); });
  else console.log('unexpected url');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
