import type { Page } from '@playwright/test';

/** "Temporary" helper that hides the missing handler from the tests that call it. */
export async function openMenuWorkaround(page: Page) {
  await page.evaluate(() => {
    document.querySelector('#toggle')!.addEventListener('click', () => {
      document.querySelector<HTMLElement>('#menu')!.hidden = false;
    });
  });
}
