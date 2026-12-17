import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareAssertions, type AssertionChange } from '../../src/compare/assertions.ts';
import { buildFileModel } from '../../src/compare/testmodel.ts';
import { IMPORTS, rules, scenario, spec } from './compare-fixture.ts';

function body(code: string, prelude = '') {
  const model = buildFileModel('t.spec.ts', `${IMPORTS}${prelude}\ntest('t', async ({ page }) => {\n${code}\n});\n`);
  assert.equal(model.tests.length, 1);
  return model.tests[0]!.facts.assertions;
}

function diff(before: string, after: string, prelude = ''): AssertionChange[] {
  return compareAssertions(body(before, prelude), body(after, prelude));
}

const summary = (changes: AssertionChange[]) => changes.map((change) => `${change.rule}/${change.priority}`).sort();

const TOTAL = "await expect(page.getByTestId('total')).toHaveText('$46.99');";
const ROWS = "await expect(page.getByRole('row')).toHaveCount(3);";

test('row: assertion removed with no plausible replacement → high', () => {
  assert.deepEqual(summary(diff(`${TOTAL}\n${ROWS}`, ROWS)), ['assertion-removed/high']);
});
test('row: assertion moved, reordered or reformatted → nothing', () => {
  assert.deepEqual(diff(`${TOTAL}\n${ROWS}`, `${ROWS}\nawait expect(\n  page.getByTestId("total"),\n).toHaveText("$46.99")`), []);
});
test('row: local alias rename → nothing', () => {
  const before = "const total = page.getByTestId('total');\nawait expect(total).toHaveText('$46.99');";
  const after = "const sum = page.getByTestId('total');\nawait expect(sum).toHaveText('$46.99');";
  assert.deepEqual(diff(before, after), []);
  assert.deepEqual(diff(TOTAL, after), []); // inlined ↔ aliased
});
test('row: exact text → substring with the same literal → high relaxed', () => {
  const changes = diff(TOTAL, "await expect(page.getByTestId('total')).toContainText('$46.99');");
  assert.deepEqual(summary(changes), ['assertion-relaxed/high']);
  assert.deepEqual(summary(diff("expect(label).toBe('Paid');", "expect(label).toContain('Paid');")), ['assertion-relaxed/high']);
});
test('negative: substring → exact (stronger) → nothing', () => {
  assert.deepEqual(diff("await expect(page.getByTestId('total')).toContainText('$46.99');", TOTAL), []);
});
test('negative: a longer required substring or an exact value that contains the old substring is stronger → nothing', () => {
  const status = (matcher: string, text: string) => `await expect(page.getByRole('status')).${matcher}(${JSON.stringify(text)});`;
  assert.deepEqual(diff(status('toContainText', 'accepted'), status('toHaveText', 'Payment accepted')), []);
  assert.deepEqual(diff(status('toContainText', 'accepted'), status('toContainText', 'Payment accepted')), []);
});
test('row: exact text → a shorter required substring, or a substring → part of it → high relaxed', () => {
  const total = (matcher: string, text: string) => `await expect(page.getByTestId('total')).${matcher}(${JSON.stringify(text)});`;
  const [exact] = diff(total('toHaveText', 'Total: $22.00'), total('toContainText', '$22'));
  assert.equal(`${exact?.rule}/${exact?.priority}`, 'assertion-relaxed/high');
  assert.match(exact?.explanation ?? '', /from exactly "Total: \$22\.00" to containing "\$22"/);
  assert.deepEqual(summary(diff(total('toContainText', 'Total: $22.00'), total('toContainText', 'Total'))), ['assertion-relaxed/high']);
  // An unrelated new substring is not provably weaker or stronger: review, not high.
  assert.deepEqual(summary(diff(total('toContainText', '$22.00'), total('toContainText', '$23.00'))), ['expected-value-changed/review']);
});
test('row: exact count 3 → greater than 0 on the same numeric expression → high relaxed bound', () => {
  assert.deepEqual(summary(diff("expect(await page.getByRole('row').count()).toBe(3);", "expect(await page.getByRole('row').count()).toBeGreaterThan(0);")), ['bound-relaxed/high']);
  assert.deepEqual(summary(diff(ROWS, "await expect(page.getByRole('row')).not.toHaveCount(0);")), ['bound-relaxed/high']);
});
test('negative: a bound tightened to an exact count → nothing', () => {
  assert.deepEqual(diff("expect(await page.getByRole('row').count()).toBeGreaterThan(0);", "expect(await page.getByRole('row').count()).toBe(3);"), []);
});
test('row: an exact price becomes a different price → review, expected value changed', () => {
  const changes = diff(TOTAL, "await expect(page.getByTestId('total')).toHaveText('$49.99');");
  assert.deepEqual(summary(changes), ['expected-value-changed/review']);
  assert.match(changes[0]!.explanation, /"\$46\.99" to "\$49\.99"/);
  assert.equal(changes[0]!.before?.line, 4);
  assert.equal(changes[0]!.after?.line, 4);
});
test('row: locator, negation, regex, snapshot, soft mode and timeout changes → review with a precise reason', () => {
  const cases: Array<[string, string, RegExp]> = [
    [TOTAL, "await expect(page.getByTestId('grand-total')).toHaveText('$46.99');", /subject changed/],
    ["await expect(page.getByText('Error')).toBeVisible();", "await expect(page.getByText('Error')).not.toBeVisible();", /negated/],
    ["await expect(page).toHaveURL(/checkout\\/done/);", "await expect(page).toHaveURL(/checkout/);", /pattern changed/],
    ["await expect(page).toHaveScreenshot('cart.png');", "await expect(page).toHaveScreenshot('cart-v2.png');", /snapshot/],
    [TOTAL, "await expect.soft(page.getByTestId('total')).toHaveText('$46.99');", /soft assertion/],
    [TOTAL, "await expect(page.getByTestId('total')).toHaveText('$46.99', { timeout: 60000 });", /options changed/],
  ];
  for (const [before, after, reason] of cases) {
    const changes = diff(before, after);
    assert.equal(changes.length, 1, `${before} → ${after}: ${JSON.stringify(summary(changes))}`);
    assert.equal(changes[0]!.priority, 'review');
    assert.equal(changes[0]!.rule, 'assertion-changed');
    assert.match(changes[0]!.explanation, reason);
  }
});
test('soft mode alone is never a bypass (review only, not high)', () => {
  const changes = diff(TOTAL, "await expect.soft(page.getByTestId('total')).toHaveText('$46.99');");
  assert.ok(changes.every((change) => change.priority !== 'high'));
});
test('separate review reasons: not awaited, made conditional, unverified replacement', () => {
  assert.deepEqual(summary(diff(TOTAL, "expect(page.getByTestId('total')).toHaveText('$46.99');")), ['assertion-not-awaited/review']);
  assert.deepEqual(summary(diff(TOTAL, `if (process.env.STRICT) {\n  ${TOTAL}\n}`)), ['assertion-made-conditional/review']);
  const replaced = diff(
    `await test.step('pay', async () => {\n  ${TOTAL}\n});`,
    "await test.step('pay', async () => {\n  await expect(page.getByText('Thanks')).toBeVisible();\n});",
  );
  assert.deepEqual(summary(replaced), ['assertion-replaced/review']);
});
test('a custom matcher is treated conservatively: review, low confidence, no weakening claimed', () => {
  const changes = diff("await expect(page.getByTestId('total')).toHavePrice(46.99);", "await expect(page.getByTestId('total')).toHavePriceNear(46.99);");
  assert.deepEqual(summary(changes), ['assertion-changed/review']);
  assert.equal(changes[0]!.confidence, 'low');
});
test('a shared helper edit is reported once for every test that uses it, never multiplied', () => {
  const helper = "import { expect, type Page } from '@playwright/test';\nexport async function checkTotal(page: Page) {\n  await expect(page.getByTestId('total')).toHaveText('$46.99');\n}\n";
  const prelude = "import { checkTotal } from './helpers';\n";
  const tests = { one: '  await checkTotal(page);', two: "  await page.reload();\n  await checkTotal(page);", three: "  await page.goBack();\n  await checkTotal(page);" };
  const { analysis } = scenario(
    { 'tests/helpers.ts': helper, 'tests/a.spec.ts': spec(tests, prelude) },
    { 'tests/helpers.ts': helper.replace('toHaveText', 'toContainText') },
  );
  assert.deepEqual(rules(analysis.findings), ['assertion-relaxed/high']);
  const finding = analysis.findings[0]!;
  assert.equal(finding.affectedTests, 3);
  assert.equal(finding.category, 'helper');
  assert.equal(finding.after?.file, 'tests/helpers.ts');
  assert.ok(analysis.pairs.every((pair) => pair.changes.some((change) => /helper edited: checkTotal/.test(change))));
});
test('inlining a helper assertion into the test is a move, not a removal', () => {
  const helper = "import { expect, type Page } from '@playwright/test';\nexport async function checkTotal(page: Page) {\n  await expect(page.getByTestId('total')).toHaveText('$46.99');\n}\n";
  const { analysis } = scenario(
    { 'tests/helpers.ts': helper, 'tests/a.spec.ts': spec({ one: '  await checkTotal(page);' }, "import { checkTotal } from './helpers';\n") },
    { 'tests/a.spec.ts': spec({ one: `  ${TOTAL}` }, "import { checkTotal } from './helpers';\n") },
  );
  assert.deepEqual(rules(analysis.findings).filter((rule) => rule.startsWith('assertion')), []);
});
test('a hook that loses its assertion is reported once with the tests it runs for', () => {
  const make = (hookBody: string) => `${IMPORTS}\ntest.describe('cart', () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto('/cart');\n${hookBody}\n  });\n  test('a', async ({ page }) => {\n    await expect(page).toHaveURL('/a');\n  });\n  test('b', async ({ page }) => {\n    await expect(page).toHaveURL('/b');\n  });\n});\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': make("    await expect(page.getByText('Cart')).toBeVisible();") }, { 'tests/a.spec.ts': make('') });
  assert.deepEqual(rules(analysis.findings), ['assertion-removed/high']);
  assert.equal(analysis.findings[0]!.affectedTests, 2);
  assert.match(analysis.findings[0]!.explanation, /beforeEach hook of "cart"/);
});
