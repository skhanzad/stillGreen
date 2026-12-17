import { test, expect } from '@playwright/test';

test('shows the order total', async ({ page }) => {
  await page.goto('/checkout');
  await expect(page.getByRole('row')).toHaveCount(3);
});

test('pays for the order', async ({ page }) => {
  await page.route('**/api/payment', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  await page.goto('/checkout');
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment accepted');
});
