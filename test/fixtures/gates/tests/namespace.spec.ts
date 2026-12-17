import * as pw from '@playwright/test';

// A test declared through a namespace import: pw-audit's scanner does not recognize it.
// Playwright still runs it, so the audit must report it as unanalyzed, never as clean.
pw.test('namespace-imported test', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => { document.querySelector<HTMLElement>('#menu')!.hidden = false; });
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await pw.expect(page.getByRole('menu')).toBeVisible();
});
