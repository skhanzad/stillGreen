import { expect, type Page } from '@playwright/test';

export async function expectTotal(page: Page, total: string): Promise<void> {
  await expect(page.locator('#total')).toHaveText(`Total: ${total}`);
}
