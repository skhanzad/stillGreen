import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMPORTS, scenario, spec } from './compare-fixture.ts';

const CHECKOUT = "  await page.goto('/checkout');\n  await page.getByRole('button', { name: 'Pay' }).click();\n  await expect(page.getByTestId('total')).toHaveText('$46.99');";

test('a title edit with an unchanged body is matched by structure, not reported as removed + added', () => {
  const { analysis } = scenario({ 'tests/a.spec.ts': spec({ 'pays the total': CHECKOUT }) }, { 'tests/a.spec.ts': spec({ 'charges the total': CHECKOUT }) });
  assert.equal(analysis.pairs.length, 1);
  assert.equal(analysis.pairs[0]!.status, 'renamed');
  assert.equal(analysis.pairs[0]!.match?.method, 'structure');
  assert.deepEqual(analysis.findings, []);
});

test('a title edit plus a small body edit is matched by similar structure', () => {
  const { analysis } = scenario(
    { 'tests/a.spec.ts': spec({ 'pays the total': CHECKOUT }) },
    { 'tests/a.spec.ts': spec({ 'charges the total': `${CHECKOUT}\n  await expect(page.getByText('Thanks')).toBeVisible();` }) },
  );
  assert.equal(analysis.pairs.length, 1);
  assert.equal(analysis.pairs[0]!.match?.method, 'similar-structure');
  assert.equal(analysis.pairs[0]!.status, 'edited');
});

test('formatting, comments and quote style alone change nothing', () => {
  const reformatted = `${IMPORTS}\ntest('pays the total',async({page})=>{\n  // go\n  await page.goto("/checkout")\n  await page\n    .getByRole("button", {name: "Pay"})\n    .click()\n  await expect(page.getByTestId("total")).toHaveText("$46.99")\n})\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': spec({ 'pays the total': CHECKOUT }) }, { 'tests/a.spec.ts': reformatted });
  assert.equal(analysis.pairs[0]!.status, 'unchanged');
  assert.deepEqual(analysis.findings, []);
});

test('a test moved to another file is matched as moved', () => {
  const { analysis } = scenario(
    { 'tests/a.spec.ts': spec({ 'pays the total': CHECKOUT, stays: "  await expect(page).toHaveURL('/')" }) },
    { 'tests/a.spec.ts': spec({ stays: "  await expect(page).toHaveURL('/')" }), 'tests/b.spec.ts': spec({ 'pays the total': CHECKOUT }) },
  );
  const moved = analysis.pairs.find((pair) => pair.match?.method === 'moved');
  assert.ok(moved, JSON.stringify(analysis.pairs));
  assert.equal(moved.base?.identity.file, 'tests/a.spec.ts');
  assert.equal(moved.head?.identity.file, 'tests/b.spec.ts');
  assert.equal(analysis.findings.filter((finding) => finding.rule === 'test-removed').length, 0);
});

test('duplicate title paths are flagged and never matched by title', () => {
  const dup = `${IMPORTS}\ntest('same', async ({ page }) => {\n  await expect(page).toHaveURL('/a');\n});\ntest('same', async ({ page }) => {\n  await expect(page).toHaveURL('/b');\n});\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': dup }, { 'tests/a.spec.ts': dup.replace("'/b'", "'/c'") });
  const issues = analysis.issues.filter((issue) => issue.kind === 'duplicate-identity');
  assert.equal(issues.length, 4); // two per side
  assert.ok(issues.every((issue) => issue.blocksReplay));
  assert.ok(analysis.pairs.every((pair) => pair.match?.method !== 'path-and-title'));
});

test('dynamic titles: template and loop titles are flagged; a loop blocks replay', () => {
  const dynamic = `${IMPORTS}\nconst who = 'x';\ntest(\`greets \${who}\`, async ({ page }) => {\n  await expect(page).toHaveURL('/');\n});\nfor (const size of ['s', 'm']) {\n  test(\`size \${size}\`, async ({ page }) => {\n    await expect(page.getByText(size)).toBeVisible();\n  });\n}\n`;
  const { analysis } = scenario({ 'tests/a.spec.ts': dynamic }, { 'tests/a.spec.ts': `${dynamic}\n` });
  const issues = analysis.issues.filter((issue) => issue.kind === 'dynamic-title' && issue.side === 'head');
  assert.equal(issues.length, 2);
  assert.deepEqual(issues.map((issue) => issue.blocksReplay).sort(), [false, true]);
});

test('a deleted test is reported once with its assertion count; a deleted file once for all its tests', () => {
  const { analysis } = scenario(
    {
      'tests/a.spec.ts': spec({ keep: "  await expect(page).toHaveURL('/')", gone: `${CHECKOUT}\n  await expect(page.getByRole('row')).toHaveCount(3);` }),
      'tests/b.spec.ts': spec({ one: "  await expect(page).toHaveURL('/1')", two: "  await expect(page).toHaveURL('/2')" }),
    },
    { 'tests/a.spec.ts': spec({ keep: "  await expect(page).toHaveURL('/')" }), 'tests/b.spec.ts': null },
  );
  const removed = analysis.findings.filter((finding) => finding.rule === 'test-removed');
  assert.equal(removed.length, 1);
  assert.equal(removed[0]!.priority, 'high');
  assert.match(removed[0]!.explanation, /2 assertion/);
  assert.equal(analysis.findings.filter((finding) => finding.rule === 'assertion-removed').length, 0);
  const file = analysis.findings.filter((finding) => finding.rule === 'test-file-removed');
  assert.equal(file.length, 1);
  assert.equal(file[0]!.tests.length, 2);
  assert.equal(analysis.pairs.filter((pair) => pair.status === 'removed').length, 3);
});
