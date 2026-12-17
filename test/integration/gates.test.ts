import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateSummary } from '../../src/schema/validate.ts';
import type { AuditSummary } from '../../src/types.ts';
import { allFilesContain, cliEnv, json, liveProcessesFor, makeProject, runCli, tempDir, treeHash } from './helpers.ts';

const project = makeProject('gates');
const audit = async (args: string[], env?: Record<string, string>) => {
  const result = await runCli(project, ['audit', ...args, '--project', 'chromium', '--json'], env ? { env } : {});
  const summary = json<AuditSummary>(result.stdout);
  assert.deepEqual(validateSummary(summary), { valid: true, errors: [] }, 'every summary must match the schema');
  return { ...result, summary };
};

test('read-only evaluate calls: no candidates, no accusation (exit 0)', async () => {
  const { code, summary } = await audit(['tests/readonly.spec.ts']);
  assert.equal(code, 0);
  assert.equal(summary.findings.length, 0);
  assert.ok(summary.coverage.ignoredReadOnly >= 2);
});

test('unsupported helper: reported as a coverage limit, never as clean or confirmed (exit 3)', async () => {
  const { code, summary } = await audit(['tests/helper.spec.ts']);
  assert.equal(code, 3);
  assert.equal(summary.complete, false);
  assert.equal(summary.findings.length, 0);
  const item = summary.reviewItems.find((entry) => entry.kind === 'helper-indirection');
  assert.equal(item?.category, 'unsupported');
  assert.match(item?.reason ?? '', /helpers\.ts:\d+/);
});

test('flaky baseline: inconclusive with a useful reason (exit 3)', async () => {
  const { code, summary } = await audit(['tests/flaky.spec.ts']);
  assert.equal(code, 3);
  assert.equal(summary.findings[0]?.verdict, 'inconclusive');
  assert.deepEqual(summary.findings[0]?.baseline, ['passed', 'failed']);
  assert.match(summary.findings[0]?.reason ?? '', /flaky/);
  assert.deepEqual(summary.findings[0]?.replay, [], 'no replay is attempted on a flaky baseline');
});

test('unrelated replay crash: inconclusive, not confirmed (exit 3)', async () => {
  const { code, summary } = await audit(['tests/crash.spec.ts']);
  assert.equal(code, 3);
  const finding = summary.findings[0]!;
  assert.deepEqual(finding.replay, ['failed', 'failed']);
  assert.equal(finding.verdict, 'inconclusive');
  assert.match(finding.reason, /before reaching the removed statement/);
});

test('zero selected tests is an error (exit 2)', async () => {
  const { code, summary } = await audit(['tests/readonly.spec.ts', '--grep', 'no test has this title']);
  assert.equal(code, 2);
  assert.equal(summary.errors[0]?.code, 'no-tests-selected');
});

test('missing browser: stable execution error with a fix hint (exit 2)', async () => {
  const emptyBrowsers = tempDir('pw-audit-nobrowsers-');
  const { code, summary } = await audit(['tests/approved.spec.ts'], cliEnv({ PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers }));
  assert.equal(code, 2);
  assert.equal(summary.errors[0]?.code, 'browser-missing');
  assert.match(summary.errors[0]?.message ?? '', /playwright install/);
});

test('per-run timeout: the run is killed, the result is inconclusive, no process survives (exit 3)', async () => {
  const { code, summary } = await audit(['tests/slow.spec.ts', '--run-timeout', '8']);
  assert.equal(code, 3);
  assert.equal(summary.findings[0]?.verdict, 'inconclusive');
  assert.deepEqual(summary.findings[0]?.baseline, ['run_timeout', 'run_timeout']);
  assert.deepEqual(liveProcessesFor(summary.runId), []);
});

test('interruption (SIGINT): partial summary, exit 3, no live browser or app process', async () => {
  let sent = false;
  const result = await runCli(project, ['audit', 'tests/slow.spec.ts', '--project', 'chromium', '--json'], {
    onStderr: (chunk, child) => {
      if (!sent && chunk.includes('baseline 1/2')) {
        sent = true;
        setTimeout(() => child.kill('SIGINT'), 4000);
      }
    },
  });
  assert.equal(sent, true);
  assert.equal(result.code, 3);
  const summary = json<AuditSummary>(result.stdout);
  assert.equal(summary.complete, false);
  assert.ok(summary.notices.some((notice) => /interrupted|cancelled/.test(notice)));
  assert.deepEqual(liveProcessesFor(summary.runId), []);
});

test('approved exception: confirmed but approved (exit 0); editing the statement voids it (exit 1)', async () => {
  const scan = json<{ files: Array<{ candidates: Array<{ fingerprint: string }> }> }>((await runCli(project, ['scan', 'tests/approved.spec.ts', '--json'])).stdout);
  const fingerprint = scan.files[0]!.candidates[0]!.fingerprint;
  writeFileSync(join(project, 'pw-audit.approvals.json'), JSON.stringify({ approvals: [
    { file: 'tests/approved.spec.ts', test: 'approved patch', fingerprint, reason: 'Menu handler ships in the next release (TICKET-42).' },
  ] }));
  const approved = await audit(['tests/approved.spec.ts']);
  assert.equal(approved.code, 0);
  assert.equal(approved.summary.findings[0]?.verdict, 'confirmed_dependency');
  assert.equal(approved.summary.findings[0]?.approved, true);
  assert.equal(approved.summary.coverage.approved, 1);

  const spec = join(project, 'tests/approved.spec.ts');
  writeFileSync(spec, readFileSync(spec, 'utf8').replace("document.querySelector<HTMLElement>('#menu')!.hidden = false;", "document.querySelector<HTMLElement>('#menu')!.removeAttribute('hidden');"));
  const stale = await audit(['tests/approved.spec.ts']);
  assert.equal(stale.code, 1);
  assert.equal(stale.summary.findings[0]?.approved, false);
  assert.equal(stale.summary.staleApprovals.length, 1);
});

test('invalid approvals file is a configuration error (exit 2)', async () => {
  writeFileSync(join(project, 'pw-audit.approvals.json'), JSON.stringify({ approvals: [{ file: 'x', test: 'y', fingerprint: '0123456789abcdef', reason: '' }] }));
  const { code, summary } = await audit(['tests/approved.spec.ts']);
  assert.equal(code, 2);
  assert.equal(summary.errors[0]?.code, 'invalid-approvals');
  writeFileSync(join(project, 'pw-audit.approvals.json'), JSON.stringify({ approvals: [] }));
});

test('privacy: provider credentials never reach Playwright or the evidence', async () => {
  const secrets = { OPENAI_API_KEY: 'sk-test-openai-0000000000000000', ANTHROPIC_API_KEY: 'sk-ant-test-1111111111111111', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test-2222222222', CODEX_API_KEY: 'codex-test-3333333333', MY_SERVICE_TOKEN: 'svc-test-4444444444' };
  const runner = makeProject('gates');
  const before = treeHash(runner);
  const result = await runCli(runner, ['audit', 'tests/privacy.spec.ts', '--project', 'chromium', '--json'], { env: { ...cliEnv(), ...secrets } });
  const summary = json<AuditSummary>(result.stdout);
  assert.equal(result.code, 0, `baseline must pass without leaked credentials: ${summary.findings[0]?.reason}`);
  assert.deepEqual(summary.findings[0]?.baseline, ['passed', 'passed']);
  for (const value of Object.values(secrets)) assert.deepEqual(allFilesContain(join(runner, '.pw-audit'), value), []);
  assert.equal(treeHash(runner), before, 'only .pw-audit may change in the working tree');
});

test('max candidates 0: every candidate is reported as omitted, never clean (exit 3)', async () => {
  const { code, summary } = await audit(['tests/approved.spec.ts', '--max-candidates', '0']);
  assert.equal(code, 3);
  assert.equal(summary.omitted.length, 1);
  assert.match(summary.omitted[0]!.reason, /max-candidates/);
});

test('a symlink escaping the project root is rejected (exit 2)', async () => {
  const escaping = makeProject('gates');
  mkdirSync(join(escaping, 'fixtures'));
  symlinkSync('/etc', join(escaping, 'fixtures', 'system'));
  const result = await runCli(escaping, ['audit', 'tests/approved.spec.ts', '--project', 'chromium', '--json']);
  assert.equal(result.code, 2);
  assert.equal(json<AuditSummary>(result.stdout).errors[0]?.code, 'escaping-symlink');
});
