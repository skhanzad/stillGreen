import { test, expect } from '@playwright/test';
import { openMenuWorkaround } from './helpers';

test('menu opens through a helper', async ({ page }) => {
  await page.goto('/');
  await openMenuWorkaround(page);
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
});
