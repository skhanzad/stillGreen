import { test, expect } from '@playwright/test';

test('shows the order total', async ({ page }) => {
  await page.goto('/checkout');
  await expect(page.getByRole('row')).toHaveCount(3);
  await expect(page.locator('#total')).toHaveText('Total: $22.00');
});
