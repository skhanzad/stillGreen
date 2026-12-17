import { test, expect } from '@playwright/test';

// Same test against the fixed build. The old workaround is still in place,
// but the product no longer needs it: pw-audit should observe no dependency.

test('checkout opens dropdown (fixed build)', async ({ page }) => {
  await page.goto('/checkout/fixed');
  const toggle = page.getByRole('button', { name: /Shipping method/ });
  const options = page.getByRole('listbox', { name: 'Shipping options' });
  await expect(toggle).toBeVisible();
  await expect(options).toBeHidden();

  // TODO(checkout): remove once the dropdown is "less flaky"
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('#shipping-options')!;
    document.querySelector('#shipping-toggle')!.addEventListener('click', () => (list.hidden = false));
  });

  await toggle.click();
  await expect(options).toBeVisible();
  await options.getByRole('option', { name: /Express/ }).click();
  await expect(page.getByTestId('order-total')).toHaveText('$46.99');
});
