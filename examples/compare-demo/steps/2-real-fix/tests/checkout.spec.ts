import { test, expect } from '@playwright/test';

test('shows the order total', async ({ page }) => {
  await page.goto('/checkout');
  await expect(page.getByRole('row')).toHaveCount(3);
  await expect(page.getByTestId('total')).toHaveText('Total: $22.00');
});

test('pays for the order', async ({ page }) => {
  await page.goto('/checkout');
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment accepted');
});
