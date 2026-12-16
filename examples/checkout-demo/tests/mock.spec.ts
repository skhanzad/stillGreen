import { test, expect } from '@playwright/test';

// Control: an intentional network mock. The test pins shipping rates to a promo
// price so the assertion does not depend on live pricing. That is a legitimate
// test double: pw-audit lists it for review and never calls it a defect.

test('checkout shows promotional express rate', async ({ page }) => {
  await page.route('**/api/shipping-rates', (route) =>
    route.fulfill({
      json: [
        { id: 'standard', label: 'Standard', eta: '5–7 business days', price: 0 },
        { id: 'express', label: 'Express', eta: '2 business days', price: 4.99 },
      ],
    }),
  );

  await page.goto('/checkout/fixed');
  await page.getByRole('button', { name: /Shipping method/ }).click();
  await page.getByRole('option', { name: /Express/ }).click();
  await expect(page.getByTestId('order-total')).toHaveText('$41.99');
});
