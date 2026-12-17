import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareConfig } from '../../src/compare/bypass.ts';
import { configProperties } from '../../src/compare/inventory.ts';
import { IMPORTS, rules, scenario, spec } from './compare-fixture.ts';

const PAY = "  await page.goto('/checkout');\n  await page.getByRole('button', { name: 'Pay' }).click();\n  await expect(page.getByTestId('total')).toHaveText('$46.99');";
const OTHER = "  await expect(page).toHaveURL('/');";

function only(before: Record<string, string>, after: Record<string, string>, prelude = '') {
  return scenario({ 'tests/a.spec.ts': spec(before, prelude) }, { 'tests/a.spec.ts': spec(after, prelude) }).analysis;
}

function variant(decl: string, body = PAY): string {
  return `${IMPORTS}\n${decl}('pays', async ({ page }) => {\n${body}\n});\n\ntest('other', async ({ page }) => {\n${OTHER}\n});\n`;
}

test('unconditional skip and fixme on a test are high priority', () => {
  for (const [decl, rule] of [['test.skip', 'test-skipped'], ['test.fixme', 'test-fixme']] as const) {
    const { analysis } = scenario({ 'tests/a.spec.ts': variant('test') }, { 'tests/a.spec.ts': variant(decl) });
    assert.deepEqual(rules(analysis.findings), [`${rule}/high`], decl);
    assert.equal(analysis.findings[0]!.tests[0]!.titlePath.join(' > '), 'pays');
  }
});

test('test.only excludes every other test and names them', () => {
  const { analysis } = scenario({ 'tests/a.spec.ts': variant('test') }, { 'tests/a.spec.ts': variant('test.only') });
  assert.deepEqual(rules(analysis.findings), ['focused-only/high']);
  assert.deepEqual(analysis.findings[0]!.excludedTests.map((item) => item.titlePath.join(' > ')), ['other']);
});

test('an inherited describe.skip reaches every test in the suite', () => {
  const suite = (mod: string) => `${IMPORTS}\ntest.describe${mod}('checkout', () => {\n  test('pays', async ({ page }) => {\n${PAY}\n  });\n  test('refunds', async ({ page }) => {\n${OTHER}\n  });\n});\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': suite('') }, { 'tests/a.spec.ts': suite('.skip') });
  assert.deepEqual(rules(analysis.findings), ['test-skipped/high', 'test-skipped/high']);
});

test('conditional skip and test.fail need review, not high priority', () => {
  const conditional = only({ pays: PAY }, { pays: `  test.skip(process.env.CI === 'true', 'flaky in CI');\n${PAY}` });
  assert.deepEqual(rules(conditional.findings), ['conditional-skip/review']);
  const failing = only({ pays: PAY }, { pays: `  test.fail();\n${PAY}` });
  assert.deepEqual(rules(failing.findings), ['expected-failure/review']);
});

test('an unconditional return before the checks is high; a conditional one is review; a return after all checks is fine', () => {
  assert.deepEqual(rules(only({ pays: PAY }, { pays: `  await page.goto('/checkout');\n  return;\n${PAY}` }).findings), ['unreachable-assertions/high']);
  assert.deepEqual(rules(only({ pays: PAY }, { pays: `  if (process.env.FAST) return;\n${PAY}` }).findings), ['unreachable-assertions/review']);
  assert.deepEqual(rules(only({ pays: PAY }, { pays: `${PAY}\n  return;` }).findings), []);
});

test('an empty catch around assertions is a suppressed failure (high); a swallowed action failure is review', () => {
  const wrapped = `  await page.goto('/checkout');\n  try {\n    await expect(page.getByTestId('total')).toHaveText('$46.99');\n  } catch {\n    // ignore\n  }`;
  const base = "  await page.goto('/checkout');\n  await expect(page.getByTestId('total')).toHaveText('$46.99');";
  assert.ok(rules(only({ pays: base }, { pays: wrapped }).findings).includes('suppressed-failure/high'));
  const promise = "  await page.goto('/checkout');\n  await page.getByRole('button', { name: 'Pay' }).click().catch(() => {});\n  await expect(page.getByTestId('total')).toHaveText('$46.99');";
  assert.deepEqual(rules(only({ pays: PAY }, { pays: promise }).findings), ['possibly-suppressed-failure/review']);
});

test('negative: a rethrow, a failing fallback and a finally cleanup are not bypasses', () => {
  const rethrow = `  await page.goto('/checkout');\n  try {\n    await expect(page.getByTestId('total')).toHaveText('$46.99');\n  } catch (error) {\n    await page.screenshot({ path: 'debug.png' });\n    throw error;\n  }`;
  const fallback = `  await page.goto('/checkout');\n  try {\n    await expect(page.getByTestId('total')).toHaveText('$46.99');\n  } catch {\n    await expect(page.getByTestId('total-legacy')).toHaveText('$46.99');\n  }`;
  const cleanup = `  await page.goto('/checkout');\n  try {\n    await expect(page.getByTestId('total')).toHaveText('$46.99');\n  } finally {\n    await page.close();\n  }`;
  const base = "  await page.goto('/checkout');\n  await expect(page.getByTestId('total')).toHaveText('$46.99');";
  for (const head of [rethrow, fallback, cleanup]) {
    const found = rules(only({ pays: base }, { pays: head }).findings).filter((rule) => /suppressed|unreachable|skip|fixme/.test(rule));
    assert.deepEqual(found, [], head);
  }
});

test('a skip added to a shared beforeEach is reported once, with every affected test', () => {
  const make = (extra: string) => `${IMPORTS}\ntest.describe('cart', () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto('/cart');\n${extra}\n  });\n  test('a', async ({ page }) => {\n    await expect(page).toHaveURL('/a');\n  });\n  test('b', async ({ page }) => {\n    await expect(page).toHaveURL('/b');\n  });\n});\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': make('') }, { 'tests/a.spec.ts': make('    test.skip();') });
  assert.deepEqual(rules(analysis.findings), ['test-skipped/high']);
  assert.equal(analysis.findings[0]!.affectedTests, 2);
});

test('a deleted spec file is detected, grouped once, and lists the tests it excluded', () => {
  const { analysis } = scenario({ 'tests/a.spec.ts': spec({ pays: PAY, refunds: OTHER }), 'tests/b.spec.ts': spec({ stays: OTHER }) }, { 'tests/a.spec.ts': null });
  assert.deepEqual(rules(analysis.findings), ['test-file-removed/high']);
  assert.equal(analysis.findings[0]!.excludedTests.length, 2);
});

test('config: more retries and discovery filters need review; unrelated settings are informational', () => {
  const base = "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests', retries: 0, use: { baseURL: 'http://127.0.0.1:3000' } });\n";
  const head = "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests', retries: 2, testIgnore: ['**/checkout*'], use: { baseURL: 'http://127.0.0.1:4000' } });\n";
  const changes = compareConfig(configProperties('playwright.config.ts', base), configProperties('playwright.config.ts', head));
  assert.deepEqual(changes.map((change) => `${change.rule}/${change.priority}:${change.keys.join(',')}`), [
    'retries-increased/review:retries', 'config-changed/review:testIgnore', 'config-changed/info:use',
  ]);
  assert.deepEqual(compareConfig(configProperties('playwright.config.ts', base), configProperties('playwright.config.ts', base.replace(/'/g, '"'))), []);
});
