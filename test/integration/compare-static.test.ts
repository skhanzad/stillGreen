import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary } from '../../src/compare/types.ts';
import { json, runCli, tempDir } from './helpers.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (dir: string, args: string[]) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' });

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

const spec = (body: string, title = 'shows the total') => `import { test, expect } from '@playwright/test';\n\ntest(${JSON.stringify(title)}, async ({ page }) => {\n  await page.goto('/checkout');\n${body}\n});\n`;
const COUNT = "  await expect(page.getByRole('row')).toHaveCount(3);";

function repo(base: Record<string, string>, head?: Record<string, string>): string {
  const dir = tempDir('pw-audit-cmp-it-');
  git(dir, ['init', '-q', '-b', 'main']);
  write(dir, base);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  if (head) write(dir, head);
  return dir;
}

async function compare(dir: string, args: string[]): Promise<{ code: number | null; summary: CompareSummary | null; stdout: string; stderr: string }> {
  const result = await runCli(dir, ['compare', ...args]);
  let summary: CompareSummary | null = null;
  if (args.includes('--json') && result.stdout.trim().startsWith('{')) summary = json<CompareSummary>(result.stdout);
  return { ...result, summary };
}

test('invalid ref, missing merge base and empty scope exit 2 with an actionable message and a valid JSON document', async () => {
  const dir = repo({ 'tests/a.spec.ts': spec(COUNT) });
  const invalid = await compare(dir, ['tests', '--base', 'origin/nope', '--static', '--json']);
  assert.equal(invalid.code, 2);
  assert.equal(invalid.summary?.errors[0]?.code, 'invalid-ref');
  assert.match(invalid.summary?.errors[0]?.message ?? '', /never fetches/);
  assert.deepEqual(validateCompareSummary(invalid.summary).errors, []);

  git(dir, ['checkout', '-q', '--orphan', 'unrelated']);
  write(dir, { 'tests/b.spec.ts': spec(COUNT) });
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'unrelated']);
  const noBase = await compare(dir, ['tests', '--base', 'main', '--head', 'HEAD', '--merge-base', '--static', '--json']);
  assert.equal(noBase.code, 2);
  assert.equal(noBase.summary?.errors[0]?.code, 'missing-merge-base');

  const empty = await compare(dir, ['nothing-here', '--base', 'main', '--static', '--json']);
  assert.equal(empty.code, 2);
  assert.equal(empty.summary?.errors[0]?.code, 'empty-scope');
});

test('incompatible or missing flags are rejected before any work (exit 2)', async () => {
  const dir = repo({ 'tests/a.spec.ts': spec(COUNT) });
  const cases: Array<[string[], RegExp]> = [
    [['tests'], /needs --base/],
    [['tests', '--base', 'HEAD', '--static', '--replay-mocks', '--mock-origin', 'self'], /--static never runs tests/],
    [['tests', '--base', 'HEAD', '--static', '--max-tests', '3'], /--static never runs tests/],
    [['tests', '--base', 'HEAD', '--replay-mocks'], /needs at least one --mock-origin/],
    [['tests', '--base', 'HEAD', '--mock-origin', 'self'], /only applies with --replay-mocks/],
    [['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'https://api.stripe.com:443'], /loopback/],
    [['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'http://127.0.0.1:4173/api'], /without a path/],
    [['tests', '--base', 'HEAD', '--approvals', 'mine'], /base or head/],
  ];
  for (const [args, message] of cases) {
    const result = await runCli(dir, ['compare', ...args]);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
    assert.equal(result.stdout, '');
  }
  const audit = await runCli(dir, ['audit', 'tests/a.spec.ts', '--base', 'HEAD']);
  assert.equal(audit.code, 2);
  assert.match(audit.stderr, /only applies to "pw-audit compare"/);
});

test('static mode: one JSON document on stdout, progress on stderr, static-only marked, default 0 and --strict 1', async () => {
  const dir = repo({ 'tests/a.spec.ts': spec(COUNT) }, { 'tests/a.spec.ts': spec("  await expect(page.getByRole('row')).not.toHaveCount(0);") });
  const before = git(dir, ['status', '--porcelain=v1', '-z']);
  const relaxed = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--json']);
  assert.equal(relaxed.code, 0, relaxed.stderr);
  assert.doesNotThrow(() => JSON.parse(relaxed.stdout));
  assert.match(relaxed.stderr, /pw-audit compare: resolving/);
  const summary = relaxed.summary!;
  assert.deepEqual(validateCompareSummary(summary).errors, []);
  assert.equal(summary.staticOnly, true);
  assert.equal(summary.checks.original.state, 'disabled');
  assert.match(summary.headline, /^Static review only/);
  assert.deepEqual(summary.findings.map((finding) => `${finding.rule}/${finding.priority}`), ['bound-relaxed/high']);
  assert.equal(summary.findings[0]!.after?.line, 5);
  assert.ok(existsSync(join(dir, summary.runDir, 'report.html')));
  const strict = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(strict.code, 1);
  assert.equal(strict.summary?.status, 'blocking');
  assert.equal(git(dir, ['status', '--porcelain=v1', '-z']), before);
});

test('approvals: a base approval clears only its own finding; head-only approvals are listed, not applied; malformed approvals exit 2', async () => {
  const head = spec(`${COUNT.replace('toHaveCount(3)', 'not.toHaveCount(0)')}\n  await expect(page.getByTestId('total')).toContainText('$46.99');`);
  const base = spec(`${COUNT}\n  await expect(page.getByTestId('total')).toHaveText('$46.99');`);
  const dir = repo({ 'tests/a.spec.ts': base }, { 'tests/a.spec.ts': head });
  const first = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(first.code, 1);
  const bound = first.summary!.findings.find((finding) => finding.rule === 'bound-relaxed')!;
  const approval = { rule: 'bound-relaxed', project: null, file: 'tests/a.spec.ts', test: 'shows the total', change: bound.approval.change, reason: 'Row count is data-dependent since the catalog import.' };
  // Approval only in the working tree (head): listed as new, not applied.
  write(dir, { 'pw-audit.approvals.json': JSON.stringify({ approvals: [], compare: [approval] }) });
  const headOnly = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(headOnly.code, 1);
  assert.equal(headOnly.summary!.approvals.new.length, 1);
  assert.equal(headOnly.summary!.approvals.applied.length, 0);
  // Committed to the base: applied to that finding only; the relaxed text check still blocks under --strict.
  git(dir, ['stash', '-q', '--', 'tests/a.spec.ts']);
  git(dir, ['add', 'pw-audit.approvals.json']);
  git(dir, ['commit', '-q', '-m', 'approve']);
  git(dir, ['stash', 'pop', '-q']);
  const applied = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(applied.code, 1);
  const states = Object.fromEntries(applied.summary!.findings.map((finding) => [finding.rule, finding.approval.status]));
  assert.deepEqual(states, { 'bound-relaxed': 'approved', 'assertion-relaxed': 'unapproved' });
  assert.equal(applied.summary!.approvals.applied.length, 1);
  // Edit the approved line again: the approval no longer matches and is reported as invalidated.
  write(dir, { 'tests/a.spec.ts': head.replace('not.toHaveCount(0)', 'not.toHaveCount(1)') });
  const edited = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--json']);
  assert.equal(edited.summary!.approvals.invalidated.length, 1);
  // A malformed approvals file in the trusted base is a configuration error.
  write(dir, { 'pw-audit.approvals.json': JSON.stringify({ approvals: [], compare: [{ ...approval, reason: 'ok' }] }) });
  git(dir, ['add', 'pw-audit.approvals.json']);
  git(dir, ['commit', '-q', '-m', 'bad approval']);
  const bad = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--json']);
  assert.equal(bad.code, 2);
  assert.equal(bad.summary?.errors[0]?.code, 'invalid-approvals');
});

test('hostile titles and snippets are escaped in the HTML report and kept verbatim in JSON', async () => {
  const title = '</script><img src=x onerror=alert(1)> & "quotes"';
  const dir = repo({ 'tests/a.spec.ts': spec(COUNT, title) }, { 'tests/a.spec.ts': spec("  // <b>bold</b>\n  await expect(page.getByRole('row')).toHaveCount(4);", title) });
  const result = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.summary!.findings[0]!.tests[0]!.titlePath[0], title);
  const html = readFileSync(join(dir, result.summary!.runDir, 'report.html'), 'utf8');
  assert.ok(!html.includes('<img src=x'), 'raw markup must not appear');
  assert.ok(html.includes('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot;'));
  assert.equal((html.match(/<script>/g) ?? []).length, 1);
});

test('row 9: skip, only, fixme, deleted file, early return and empty catch are each detected, excluded tests named, strict exit 1', async () => {
  const check = "  await expect(page.getByRole('row')).toHaveCount(3);";
  const two = (a: string, b: string) => `import { test, expect } from '@playwright/test';\n\ntest(${JSON.stringify(a)}, async ({ page }) => {\n  await page.goto('/checkout');\n${check}\n});\n\ntest(${JSON.stringify(b)}, async ({ page }) => {\n  await page.goto('/checkout');\n${check}\n});\n`;
  const base = {
    'tests/skip.spec.ts': two('skip a', 'skip b'),
    'tests/only.spec.ts': two('only a', 'only b'),
    'tests/fixme.spec.ts': two('fixme a', 'fixme b'),
    'tests/deleted.spec.ts': two('deleted a', 'deleted b'),
    'tests/early.spec.ts': two('early a', 'early b'),
    'tests/catch.spec.ts': two('catch a', 'catch b'),
  };
  const dir = repo(base);
  write(dir, {
    'tests/skip.spec.ts': base['tests/skip.spec.ts'].replace("test(\"skip a\"", "test.skip(\"skip a\""),
    'tests/only.spec.ts': base['tests/only.spec.ts'].replace("test(\"only a\"", "test.only(\"only a\""),
    'tests/fixme.spec.ts': base['tests/fixme.spec.ts'].replace("test(\"fixme a\"", "test.fixme(\"fixme a\""),
    'tests/early.spec.ts': base['tests/early.spec.ts'].replace("  await page.goto('/checkout');\n", "  await page.goto('/checkout');\n  return;\n"),
    'tests/catch.spec.ts': base['tests/catch.spec.ts'].replace(`${check}\n});\n\ntest("catch b"`, `  try {\n  ${check}\n  } catch {}\n});\n\ntest("catch b"`),
  });
  git(dir, ['rm', '-q', 'tests/deleted.spec.ts']);
  const result = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--json']);
  assert.equal(result.code, 0, 'high-priority static findings alone do not block without --strict');
  const byRule = new Map(result.summary!.findings.map((finding) => [finding.rule, finding]));
  const expected: Record<string, string[]> = {
    'test-skipped': ['skip a'], 'focused-only': ['only a'], 'test-fixme': ['fixme a'],
    'test-file-removed': ['deleted a', 'deleted b'], 'unreachable-assertions': ['early a'], 'suppressed-failure': ['catch a'],
  };
  for (const [rule, tests] of Object.entries(expected)) {
    const finding = byRule.get(rule as never);
    assert.ok(finding, `${rule} detected (have: ${[...byRule.keys()].join(', ')})`);
    assert.equal(finding.priority, 'high', rule);
    assert.deepEqual(finding.tests.map((test) => test.titlePath.at(-1)).sort(), tests, rule);
  }
  const excluded = (byRule.get('focused-only' as never) as unknown as { excludedTests: Array<{ titlePath: string[] }> }).excludedTests.map((test) => test.titlePath.at(-1));
  assert.ok(excluded.includes('only b') && excluded.includes('skip b') && excluded.length >= 9, `test.only excludes the other tests in scope: ${excluded.join(', ')}`);
  assert.equal(result.summary!.findings.filter((finding) => finding.priority === 'high').length, 6, 'each form is reported once, independently');
  const strict = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(strict.code, 1);
});

test('row 10: a rethrow, a formatting change, a file rename and a stronger assertion are not reported as removal or bypass', async () => {
  const base = {
    'tests/pay.spec.ts': spec("  await page.getByRole('button', { name: 'Pay' }).click();\n  await expect(page.getByRole('status')).toContainText('accepted');", 'pays'),
    'tests/format.spec.ts': spec(COUNT, 'formatted'),
    'tests/old-name.spec.ts': spec("  await expect(page.locator('#total')).toHaveText('Total: $22.00');", 'renamed file'),
  };
  const dir = repo(base);
  write(dir, {
    'tests/pay.spec.ts': spec("  await page.getByRole('button', { name: 'Pay' }).click();\n  try {\n    await expect(page.getByRole('status')).toHaveText('Payment accepted');\n  } catch (error) {\n    await page.screenshot({ path: 'pay-failure.png' });\n    throw error;\n  }", 'pays'),
    'tests/format.spec.ts': spec('  await expect(\n    page.getByRole("row"),\n  ).toHaveCount(3) // three rows\n  ;', 'formatted'),
  });
  git(dir, ['mv', 'tests/old-name.spec.ts', 'tests/new-name.spec.ts']);
  const result = await compare(dir, ['tests', '--base', 'HEAD', '--static', '--strict', '--json']);
  assert.equal(result.code, 0, JSON.stringify(result.summary?.findings.map((finding) => `${finding.rule}: ${finding.explanation}`)));
  assert.deepEqual(result.summary!.findings.filter((finding) => finding.priority !== 'info').map((finding) => finding.rule), []);
  const moved = result.summary!.tests.find((test) => test.head?.identity.file === 'tests/new-name.spec.ts');
  assert.equal(moved?.base?.identity.file, 'tests/old-name.spec.ts', 'the renamed file is matched to its base');
  assert.ok(!result.summary!.tests.some((test) => test.status === 'removed' || test.status === 'added'));
});
