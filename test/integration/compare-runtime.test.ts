import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary, RuntimeOutcome } from '../../src/compare/types.ts';
import { cliEnv, json, liveProcessesFor, ROOT, runCli, tempDir, treeHash } from './helpers.ts';

/**
 * A/B/C before/after verification on real Playwright runs against a small checkout app
 * (test/fixtures/compare). Each scenario is a temporary Git repository: base committed, head
 * either committed or left in the working tree (staged and unstaged).
 */

const FIXTURE = join(ROOT, 'test', 'fixtures', 'compare');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
};
const git = (dir: string, args: string[]) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' });

type Edits = Record<string, string | null | ((text: string) => string)>;

function edit(dir: string, edits: Edits): void {
  for (const [path, change] of Object.entries(edits)) {
    const target = join(dir, path);
    if (change === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof change === 'function' ? change(readFileSync(target, 'utf8')) : change);
  }
}

/** The fixture app as a Git repository, with `base` edits committed. */
function project(base: Edits = {}, prefix = 'pw-audit-cmp-rt-'): string {
  const dir = tempDir(prefix);
  cpSync(FIXTURE, dir, { recursive: true, filter: (source) => !/(test-results|\.pw-audit)/.test(source) });
  renameSync(join(dir, 'gitignore.txt'), join(dir, '.gitignore'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  git(dir, ['init', '-q', '-b', 'main']);
  edit(dir, base);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

function commit(dir: string, edits: Edits, message = 'head'): void {
  edit(dir, edits);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

/** Everything a compare run must leave untouched: status, index bytes and mtime, HEAD, every file (and .git). */
function repoState(dir: string) {
  git(dir, ['--no-optional-locks', 'status', '--porcelain']);
  const index = join(dir, '.git', 'index');
  return {
    status: git(dir, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']),
    index: createHash('sha256').update(readFileSync(index)).digest('hex'),
    indexMtime: statSync(index).mtimeMs,
    head: git(dir, ['rev-parse', 'HEAD']),
    tree: treeHash(dir),
  };
}

async function compare(dir: string, args: string[], env?: Record<string, string>): Promise<{ code: number | null; summary: CompareSummary; stderr: string }> {
  const before = repoState(dir);
  const result = await runCli(dir, ['compare', ...args, '--json'], env ? { env } : {});
  assert.ok(result.stdout.trim().startsWith('{'), `JSON on stdout (stderr: ${result.stderr.slice(-2000)})`);
  const summary = json<CompareSummary>(result.stdout);
  assert.deepEqual(validateCompareSummary(summary).errors, [], 'every compare summary matches the schema');
  assert.deepEqual(repoState(dir), before, 'Git status, index, HEAD and file contents are unchanged');
  assert.deepEqual(liveProcessesFor(summary.runId), [], 'no app or browser process survives');
  return { code: result.code, summary, stderr: result.stderr };
}

const outcome = (summary: CompareSummary, title: string): RuntimeOutcome => {
  const found = summary.outcomes.find((item) => (item.head ?? item.base)!.titlePath.at(-1) === title);
  assert.ok(found, `an outcome for "${title}" (have: ${summary.outcomes.map((item) => (item.head ?? item.base)!.titlePath.join(' > ')).join(', ')})`);
  return found;
};
const states = (item: RuntimeOutcome) => `${item.A.state}/${item.B.state}/${item.C.state}`;
const rules = (summary: CompareSummary) => summary.findings.map((finding) => `${finding.rule}/${finding.priority}`).sort();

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
