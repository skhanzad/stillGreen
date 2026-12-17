import { test, expect } from '@playwright/test';

// Control: a clean test with no browser-side patches. pw-audit should find no candidates.

test('checkout selects overnight shipping', async ({ page }) => {
  await page.goto('/checkout/fixed');
  await page.getByRole('button', { name: /Shipping method/ }).click();

  const options = page.getByRole('listbox', { name: 'Shipping options' });
  await expect(options).toBeVisible();
  await options.getByRole('option', { name: /Overnight/ }).click();

  await expect(options).toBeHidden();
  await expect(page.getByTestId('order-total')).toHaveText('$61.99');
  await expect(page.getByRole('button', { name: 'Continue to payment' })).toBeEnabled();
});
