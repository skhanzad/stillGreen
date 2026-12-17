import { test, expect } from '@playwright/test';

// Fails the baseline if provider credentials leak into the Playwright process.
test('no provider credentials reach the test process', async ({ page }) => {
  expect(process.env.OPENAI_API_KEY).toBeUndefined();
  expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(process.env.CODEX_API_KEY).toBeUndefined();
  expect(process.env.MY_SERVICE_TOKEN).toBeUndefined();
  await page.goto('/fixed');
  await page.evaluate(() => { document.body.dataset.audited = 'yes'; });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
