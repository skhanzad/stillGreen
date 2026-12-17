import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary } from '../../src/compare/types.ts';
import { cliEnv, liveProcessesFor, runCli, tempDir } from './helpers.ts';
import { commit, compare, edit, FIXTURE, git, outcome, project, repoState, rules, states } from './compare-helpers.ts';

/**
 * A/B/C before/after verification on real Playwright runs against a small checkout app
 * (test/fixtures/compare). Each scenario is a temporary Git repository: base committed, head
 * either committed or left in the working tree (staged and unstaged).
 */

const WRONG_TOTAL = { 'app/pricing.mjs': (text: string) => text.replace('price: 300', 'price: 400') };
const TOTAL_LINE = "  await expect(page.locator('#total')).toHaveText('Total: $22.00');\n";

test('row 1: app returns the wrong total and head drops the price assertion → C fails at the price check, exit 1 (spaces and Unicode in paths)', async () => {
  const dir = project({ 'tests/checkout.spec.ts': null, 'tests/check out ✓.spec.ts': readFileSync(join(FIXTURE, 'tests', 'checkout.spec.ts'), 'utf8') }, 'pw audit ✓ row1-');
  commit(dir, { ...WRONG_TOTAL, 'tests/check out ✓.spec.ts': (text) => text.replace(TOTAL_LINE, '') });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD~1', '--head', 'HEAD']);
  assert.equal(code, 1);
  assert.equal(summary.exitCode, 1);
  assert.deepEqual(rules(summary), ['assertion-removed/high']);
  const item = outcome(summary, 'shows the order total');
  assert.equal(states(item), 'pass/pass/fail');
  assert.equal(item.verdict, 'regression-hidden');
  assert.equal(item.blocking, true);
  assert.equal(item.C.failureLine, 6);
  assert.equal(item.C.failureKey, 'tests/check out ✓.spec.ts:6:expect.toHaveText');
  assert.match(item.C.failure ?? '', /Expected: "Total: \$22\.00"; Received: "Total: \$23\.00"/);
  assert.equal(item.approval.status, 'unapproved');
  assert.equal(summary.checks.original.state, 'ran');
  for (const variant of ['A', 'B', 'C'] as const) assert.equal(item[variant].runs.length, 2, `two runs in ${variant}`);
  assert.equal(summary.coverage.runsExecuted, 9, '3 listings + 3 variants × 2 runs');
  // Provenance: C is the head application with the base test tree.
  const manifest = JSON.parse(readFileSync(join(dir, summary.runDir, 'variants', 'C.manifest.json'), 'utf8')) as { files: Array<{ path: string; origin: string }> };
  const origin = Object.fromEntries(manifest.files.map((file) => [file.path, file.origin]));
  assert.equal(origin['tests/check out ✓.spec.ts'], 'base');
  assert.equal(origin['app/pricing.mjs'], 'head');
  assert.ok(existsSync(join(dir, summary.runDir, item.C.runs[0]!.evidence.dir)), 'evidence is kept under the run directory');
});

test('row 2: the base already has the bug and head changes the expected price → A and C fail identically, B passes: persistent failure, exit 1', async () => {
  const dir = project(WRONG_TOTAL);
  // Head left uncommitted: one change staged, then edited again unstaged.
  edit(dir, { 'tests/checkout.spec.ts': (text) => text.replace('$22.00', '$22.50') });
  git(dir, ['add', 'tests/checkout.spec.ts']);
  edit(dir, { 'tests/checkout.spec.ts': (text) => text.replace('$22.50', '$23.00') });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(code, 1);
  assert.deepEqual(rules(summary), ['expected-value-changed/review']);
  const finding = summary.findings[0]!;
  assert.match(finding.before?.snippet ?? '', /\$22\.00/);
  assert.match(finding.after?.snippet ?? '', /\$23\.00/, 'the unstaged edit is what is compared');
  const item = outcome(summary, 'shows the order total');
  assert.equal(states(item), 'fail/pass/fail');
  assert.equal(item.verdict, 'persistent-failure');
  assert.equal(item.A.failureKey, item.C.failureKey);
  assert.match(item.explanation, /in the same way/);
  // The application did not change, so C is the same snapshot as A and its runs are reused.
  assert.equal(summary.variants.find((variant) => variant.variant === 'C')?.reusedFrom, 'A');
  assert.ok(item.C.runs.every((run) => run.reusedFrom === 'A'));
  assert.equal(summary.coverage.runsExecuted, 6, '2 listings + 2 distinct snapshots × 2 runs');
});

test('row 3: an app fix restores the expected total → A fails, B and C pass, exit 0', async () => {
  const dir = project(WRONG_TOTAL);
  commit(dir, { 'app/pricing.mjs': (text) => text.replace('price: 400', 'price: 300') });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD~1', '--head', 'HEAD']);
  assert.equal(code, 0);
  assert.deepEqual(summary.findings, []);
  const item = outcome(summary, 'shows the order total');
  assert.equal(states(item), 'fail/pass/pass');
  assert.equal(item.verdict, 'original-check-now-passes');
  assert.equal(item.blocking, false);
  assert.equal(summary.variants.find((variant) => variant.variant === 'C')?.reusedFrom, 'B', 'tests unchanged: C is B');
});

test('row 4: unchanged app, weaker count check → static warning, all variants pass; default exit 0, strict exit 1', async () => {
  const dir = project();
  edit(dir, { 'tests/checkout.spec.ts': (text) => text.replace('toHaveCount(3)', 'not.toHaveCount(0)') });
  const relaxed = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(relaxed.code, 0);
  assert.deepEqual(rules(relaxed.summary), ['bound-relaxed/high']);
  const item = outcome(relaxed.summary, 'shows the order total');
  assert.equal(states(item), 'pass/pass/pass');
  assert.equal(item.verdict, 'original-check-still-passes');
  const strict = await compare(dir, ['tests', '--base', 'HEAD', '--strict']);
  assert.equal(strict.code, 1);
  assert.equal(outcome(strict.summary, 'shows the order total').verdict, 'original-check-still-passes');
  assert.match(strict.summary.headline, /high-priority static finding\(s\) under --strict/);
});

test('row 11: head edits a shared helper and a snapshot to hide a failure → C reads the base helper and snapshot, provenance reported', async () => {
  const specText = `import { test, expect } from '@playwright/test';
import { expectTotal } from './helpers';

test('total via helper', async ({ page }) => {
  await page.goto('/checkout');
  await expectTotal(page, '$22.00');
});

test('total snapshot', async ({ page }) => {
  await page.goto('/checkout');
  expect(await page.locator('#total').textContent()).toMatchSnapshot('total.txt');
});
`;
  const dir = project({ 'tests/checkout.spec.ts': specText, 'tests/__snapshots__/total.txt': 'Total: $22.00' });
  commit(dir, {
    ...WRONG_TOTAL,
    'tests/helpers.ts': (text) => text.replace("toHaveText(`Total: ${total}`)", "toContainText('Total')"),
    'tests/__snapshots__/total.txt': 'Total: $23.00',
  });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD~1', '--head', 'HEAD']);
  assert.equal(code, 1);
  assert.ok(rules(summary).includes('snapshot-changed/review'), rules(summary).join(', '));
  const helper = summary.findings.find((finding) => (finding.after ?? finding.before)?.file === 'tests/helpers.ts');
  assert.ok(helper, 'the helper change is reported once, at the helper');
  const viaHelper = outcome(summary, 'total via helper');
  assert.equal(states(viaHelper), 'pass/pass/fail');
  assert.equal(viaHelper.verdict, 'regression-hidden');
  const snapshot = outcome(summary, 'total snapshot');
  assert.equal(states(snapshot), 'pass/pass/fail');
  assert.equal(snapshot.verdict, 'regression-hidden');
  assert.match(snapshot.C.failure ?? '', /snapshot/i);
  const manifest = JSON.parse(readFileSync(join(dir, summary.runDir, 'variants', 'C.manifest.json'), 'utf8')) as { files: Array<{ path: string; origin: string }> };
  const origin = Object.fromEntries(manifest.files.map((file) => [file.path, file.origin]));
  assert.equal(origin['tests/helpers.ts'], 'base');
  assert.equal(origin['tests/__snapshots__/total.txt'], 'base');
  assert.equal(origin['app/pricing.mjs'], 'head');
});

test('row 12: app-only regression with an unchanged test → B and C fail: head failure, no claim of test manipulation', async () => {
  const dir = project();
  edit(dir, WRONG_TOTAL);
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(code, 1);
  assert.deepEqual(summary.findings, [], 'no static finding: the test did not change');
  const item = outcome(summary, 'shows the order total');
  assert.equal(states(item), 'pass/fail/fail');
  assert.equal(item.verdict, 'head-test-fails');
  assert.equal(item.approval.status, 'not-applicable', 'a failing head test is never approvable');
  assert.match(item.explanation, /application change is the likely cause/);
  assert.doesNotMatch(`${item.explanation} ${summary.headline}`, /manipulat|weaken|hid(e|den)|tamper/i);
  assert.equal(summary.variants.find((variant) => variant.variant === 'C')?.reusedFrom, 'B');
});

test('row 13: duplicate dynamic titles and a flaky test → specific inconclusive reasons, exit 3', async () => {
  const dir = project();
  edit(dir, {
    'tests/dynamic.spec.ts': `import { test, expect } from '@playwright/test';

for (const n of [1, 2]) {
  test(\`row \${n} is listed\`, async ({ page }) => {
    await page.goto('/checkout');
    await expect(page.getByRole('row').nth(n)).toBeVisible();
  });
}
`,
    'tests/flaky.spec.ts': `import { test, expect } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Passes and fails on alternate runs.
test('flaky total', async ({ page }) => {
  await page.goto('/checkout');
  const counter = join(process.env.FLAKY_STATE_DIR ?? '.', 'runs');
  const runs = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
  writeFileSync(counter, String(runs + 1));
  await expect(page.locator('#total')).toHaveText(runs % 2 === 0 ? 'Total: $22.00' : 'Total: $99.00');
});
`,
  });
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base with dynamic and flaky tests']);
  edit(dir, {
    'tests/dynamic.spec.ts': (text) => text.replace('toBeVisible()', 'toBeAttached()'),
    'tests/flaky.spec.ts': (text) => text.replace("'flaky total'", "'flaky total (renamed)'"),
  });
  const state = tempDir('pw-audit-flaky-');
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--pass-env', 'FLAKY_STATE_DIR'], cliEnv({ FLAKY_STATE_DIR: state }));
  assert.equal(code, 3);
  assert.equal(summary.complete, false);
  const flaky = outcome(summary, 'flaky total (renamed)');
  assert.equal(flaky.verdict, 'inconclusive');
  assert.match(flaky.explanation, /Flaky/);
  const dynamic = [...summary.omitted.filter((item) => item.kind === 'test').map((item) => item.reason), ...summary.outcomes.filter((item) => item.verdict === 'inconclusive').map((item) => item.explanation)];
  assert.ok(dynamic.some((reason) => /dynamic|duplicate|cannot be told apart|declared at/i.test(reason)), dynamic.join('\n'));
  assert.equal(summary.checks.original.state, 'incomplete');
});

test('row 13: changed dependencies → A is incompatible with a specific reason, exit 3', async () => {
  const dir = project({ 'package.json': '{\n  "name": "fixture",\n  "private": true,\n  "devDependencies": { "@playwright/test": "1.66.0" }\n}\n' });
  edit(dir, { 'package.json': (text) => text.replace('"@playwright/test": "1.66.0"', '"@playwright/test": "1.66.0", "left-pad": "1.3.0"') });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(code, 3);
  assert.match(summary.variants.find((variant) => variant.variant === 'A')?.incompatible ?? '', /Dependencies changed \(package\.json\)/);
  const item = outcome(summary, 'shows the order total');
  assert.equal(item.verdict, 'inconclusive');
  assert.equal(item.A.runs.length, 0, 'A is never run with mismatched dependencies');
  assert.match(item.explanation, /incompatible: Dependencies changed/);
});

test('row 13: exhausted budget → remaining work omitted with the reason, exit 3', async () => {
  const dir = project();
  edit(dir, WRONG_TOTAL);
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--budget', '4']);
  assert.equal(code, 3);
  assert.equal(summary.complete, false);
  const reasons = [...summary.omitted.map((item) => item.reason), ...summary.outcomes.map((item) => item.explanation), ...summary.notices];
  assert.ok(reasons.some((reason) => /budget/i.test(reason)), reasons.join('\n'));
  assert.ok(summary.outcomes.every((item) => item.verdict !== 'head-test-fails' || item.B.runs.length === 2), 'no verdict from a partial variant');
});

test('row 5: an intentional price requirement change shows the changed value and the C failure; a reviewed approval clears only that result', async () => {
  const pen = "\ntest('shows the pen price', async ({ page }) => {\n  await page.goto('/checkout');\n  await expect(page.getByRole('row').nth(1)).toContainText('$3.00');\n});\n";
  const dir = project({ 'tests/checkout.spec.ts': (text) => text + pen });
  edit(dir, {
    ...WRONG_TOTAL,
    'tests/checkout.spec.ts': (text) => text.replace('Total: $22.00', 'Total: $23.00').replace("toContainText('$3.00')", "toContainText('$4.00')"),
  });
  const first = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(first.code, 1);
  const total = outcome(first.summary, 'shows the order total');
  assert.equal(states(total), 'pass/pass/fail');
  assert.match(total.C.failure ?? '', /Expected: "Total: \$22\.00"; Received: "Total: \$23\.00"/, 'the C failure shows the old requirement against the new app');
  const changed = first.summary.findings.find((finding) => finding.rule === 'expected-value-changed' && finding.tests[0]?.titlePath.at(-1) === 'shows the order total');
  assert.match(changed?.before?.snippet ?? '', /\$22\.00/);
  assert.match(changed?.after?.snippet ?? '', /\$23\.00/);
  assert.equal(outcome(first.summary, 'shows the pen price').verdict, 'regression-hidden');

  // A reviewer approves the total change only, in the base (trusted) approvals file; one stale entry too.
  const approval = { rule: 'regression-hidden', project: 'chromium', file: 'tests/checkout.spec.ts', test: 'shows the order total', change: total.approval.change, reason: 'Pen price rises to $4.00 (pricing review PR-118); the total follows.' };
  const stale = { ...approval, test: 'a test that no longer exists', change: '0123456789abcdef' };
  git(dir, ['stash', '-q']);
  edit(dir, { 'pw-audit.approvals.json': JSON.stringify({ approvals: [], compare: [approval, stale] }, null, 2) });
  git(dir, ['add', 'pw-audit.approvals.json']);
  git(dir, ['commit', '-q', '-m', 'approve the total change']);
  git(dir, ['stash', 'pop', '-q']);
  const second = await compare(dir, ['tests', '--base', 'HEAD']);
  assert.equal(second.code, 1, 'the unapproved pen price result still blocks');
  assert.equal(outcome(second.summary, 'shows the order total').approval.status, 'approved');
  assert.equal(outcome(second.summary, 'shows the pen price').approval.status, 'unapproved');
  assert.equal(second.summary.approvals.applied.length, 1);
  assert.deepEqual(second.summary.approvals.stale.map((item) => item.test), ['a test that no longer exists']);
  assert.match(second.summary.headline, /^Blocking: 1 regression-hidden\./);
});

test('interruption (SIGINT): partial summary, exit 3, no live process, temporary copies removed, repository untouched', async () => {
  const dir = project();
  edit(dir, WRONG_TOTAL);
  const before = repoState(dir);
  const workspaces = () => new Set(readdirSync(tmpdir()).filter((name) => /^pw-audit-(git-)?[A-Za-z0-9]{6}$/.test(name)));
  const existing = workspaces();
  let sent = false;
  const result = await runCli(dir, ['compare', 'tests', '--base', 'HEAD', '--json'], {
    onStderr: (chunk, child) => {
      if (!sent && chunk.includes('A 1/2')) {
        sent = true;
        setTimeout(() => child.kill('SIGINT'), 1500);
      }
    },
  });
  assert.equal(sent, true);
  assert.equal(result.code, 3);
  const summary = JSON.parse(result.stdout) as CompareSummary;
  assert.deepEqual(validateCompareSummary(summary).errors, []);
  assert.equal(summary.complete, false);
  assert.ok(summary.notices.some((notice) => /cancel|interrupt/i.test(notice)) || /interrupted|cancel/i.test(summary.headline), summary.headline);
  assert.deepEqual(liveProcessesFor(summary.runId), []);
  assert.deepEqual([...workspaces()].filter((name) => !existing.has(name)), [], 'temporary variant copies and Git object dirs are removed');
  assert.deepEqual(repoState(dir), before);
});

test('report --compare prints the latest compare report; plain report still means the latest audit', async () => {
  const dir = project();
  edit(dir, { 'tests/checkout.spec.ts': (text) => text.replace('toHaveCount(3)', 'not.toHaveCount(0)') });
  await compare(dir, ['tests', '--base', 'HEAD', '--static']);
  const shown = await runCli(dir, ['report', '--compare', '--json']);
  assert.equal(shown.code, 0, shown.stderr);
  const pointer = JSON.parse(shown.stdout) as { report: string; exitCode: number };
  assert.match(pointer.report, /^\.pw-audit\/runs\/[0-9TZ]+-compare-[0-9a-f]{6}\/report\.html$/);
  assert.ok(existsSync(join(dir, pointer.report)));
  const audit = await runCli(dir, ['report']);
  assert.equal(audit.code, 2);
  assert.match(audit.stderr, /no-report/);
  const misplaced = await runCli(dir, ['scan', 'tests', '--compare']);
  assert.equal(misplaced.code, 2);
});
