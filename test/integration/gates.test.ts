import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freePort } from '../../src/runner/playwright.ts';
import { validateSummary } from '../../src/schema/validate.ts';
import type { AuditSummary } from '../../src/types.ts';
import { spawn } from 'node:child_process';
import { allFilesContain, CLI, cliEnv, json, liveProcessesFor, makeProject, ROOT, runCli, tempDir, treeHash } from './helpers.ts';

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
  const state = tempDir('flaky-state');
  const { code, summary } = await audit(['tests/flaky.spec.ts', '--pass-env', 'FLAKY_STATE_DIR'], cliEnv({ FLAKY_STATE_DIR: state }));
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

test('a test the scanner cannot recognize is reported as unanalyzed, never clean (exit 3)', async () => {
  const { code, summary } = await audit(['tests/namespace.spec.ts']);
  assert.equal(code, 3);
  assert.equal(summary.findings.length, 0);
  const item = summary.reviewItems.find((entry) => entry.kind === 'unrecognized-test');
  assert.equal(item?.category, 'unsupported');
  assert.equal(item?.testLine, 5);
});

test('template-literal titles: unsupported items are matched by line, not title (exit 3)', async () => {
  const { code, summary } = await audit(['tests/template.spec.ts']);
  assert.equal(code, 3);
  const item = summary.reviewItems.find((entry) => entry.kind === 'non-awaited-evaluate');
  assert.equal(item?.category, 'unsupported');
  assert.equal(item?.testLine, 7);
});

test('a patch in a braceless if/else is replayed with a valid edit and confirmed (exit 1)', async () => {
  const { code, summary } = await audit(['tests/braceless.spec.ts']);
  const finding = summary.findings[0]!;
  assert.equal(code, 1, finding.reason);
  assert.equal(finding.verdict, 'confirmed_dependency');
  assert.equal(finding.line, 6);
  assert.equal(finding.failureLine, 9);
});

test('a running dev server is never reused: the trial cannot start, so the result is inconclusive (exit 3)', async () => {
  const port = await freePort();
  const devServer = createServer((_request, response) => {
    // A "fixed" build: if pw-audit used this server, the replay would pass and the run would look clean.
    response.end('<button id="toggle" onclick="document.querySelector(\'#menu\').hidden=false">Open menu</button><ul id="menu" role="menu" hidden><li>x</li></ul>');
  });
  await new Promise<void>((resolve) => devServer.listen(port, '127.0.0.1', resolve));
  try {
    const { code, summary } = await audit(['tests/braceless.spec.ts', '--config', 'playwright.devserver.config.ts', '--pass-env', 'DEV_PORT'], cliEnv({ DEV_PORT: String(port) }));
    assert.equal(code, 3);
    assert.equal(summary.findings[0]?.verdict, 'inconclusive');
    assert.match(summary.findings[0]?.reason ?? '', /already used|could not run/i);
  } finally {
    devServer.close();
  }
});

test('SIGKILL of pw-audit: the orphaned run stops itself and the next audit sweeps the temp copy', async () => {
  const outputDir = tempDir('pw-audit-it-out-');
  let pid = 0;
  const result = await runCli(project, ['audit', 'tests/slow.spec.ts', '--project', 'chromium', '--json', '--output-dir', outputDir], {
    onStderr: (chunk, child) => {
      if (chunk.includes('baseline 1/2') && !pid) {
        pid = child.pid ?? 0;
        setTimeout(() => child.kill('SIGKILL'), 4000);
      }
    },
  });
  assert.equal(result.code, null, 'killed by a signal');
  const runId = readdirSync(join(outputDir, 'runs'))[0]!;
  const ownedBy = (dir: string) => {
    try {
      return JSON.parse(readFileSync(join(tmpdir(), dir, 'pw-audit-owner.json'), 'utf8')).pid as number;
    } catch {
      return 0;
    }
  };
  const leftovers = () => readdirSync(tmpdir()).filter((dir) => dir.startsWith('pw-audit-') && ownedBy(dir) === pid);
  assert.equal(leftovers().length, 1, 'SIGKILL cannot be handled, so the temp copy is left for the sweep');
  for (let waited = 0; waited < 15_000 && liveProcessesFor(runId).length > 0; waited += 500) await delay(500);
  assert.deepEqual(liveProcessesFor(runId), [], 'the orphan watchdog stops Playwright, the browser and the app');
  await audit(['tests/readonly.spec.ts']);
  assert.deepEqual(leftovers(), [], 'the next audit removes workspaces of dead pw-audit processes');
});

test('output directory safety: the project root, a parent, or a symlink is refused (exit 2)', async () => {
  const isolated = makeProject('gates');
  for (const dir of ['.', '..']) {
    const result = await runCli(isolated, ['audit', 'tests/readonly.spec.ts', '--project', 'chromium', '--output-dir', dir]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /invalid-output-dir/);
  }
  symlinkSync(tempDir(), join(isolated, '.pw-audit'));
  const linked = await runCli(isolated, ['audit', 'tests/readonly.spec.ts', '--project', 'chromium']);
  assert.equal(linked.code, 2);
  assert.match(linked.stderr, /symlink/);
});

test('an existing directory keeps its own .gitignore', async () => {
  const isolated = makeProject('gates');
  mkdirSync(join(isolated, 'evidence'));
  writeFileSync(join(isolated, 'evidence', '.gitignore'), 'keep-me\n');
  const result = await runCli(isolated, ['audit', 'tests/readonly.spec.ts', '--project', 'chromium', '--json', '--output-dir', 'evidence']);
  assert.equal(result.code, 0);
  assert.equal(readFileSync(join(isolated, 'evidence', '.gitignore'), 'utf8'), 'keep-me\n');
});

test('report --open refuses a tampered latest.json pointer (exit 2)', async () => {
  const isolated = makeProject('gates');
  mkdirSync(join(isolated, '.pw-audit'));
  writeFileSync(join(isolated, '.pw-audit', 'latest.json'), JSON.stringify({ runId: 'x', report: '../../evil.html', summary: 's', exitCode: 0 }));
  const result = await runCli(isolated, ['report', '--open']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /invalid-pointer/);
});

test('--config outside the project is refused (exit 2)', async () => {
  const outside = join(tempDir(), 'playwright.config.ts');
  writeFileSync(outside, 'export default {};\n');
  const result = await runCli(project, ['audit', 'tests/readonly.spec.ts', '--project', 'chromium', '--json', '--config', outside]);
  assert.equal(result.code, 2);
  assert.equal(json<AuditSummary>(result.stdout).errors[0]?.code, 'config-outside-project');
});

test('agent sandboxes: blocked localhost and a blocked browser launch get distinct, actionable errors (exit 2)', { skip: process.platform !== 'darwin' }, async () => {
  const cases: Array<[string, string]> = [
    ['(version 1)(allow default)(deny network-bind (local ip "*:*"))', 'localhost-blocked'],
    ['(version 1)(allow default)(deny mach-register)', 'browser-launch-failed'],
  ];
  for (const [profile, code] of cases) {
    const outputDir = tempDir('pw-audit-it-sbx-');
    const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn('sandbox-exec', ['-p', profile, process.execPath, CLI, 'audit', 'tests/approved.spec.ts', '--project', 'chromium', '--json', '--quiet', '--output-dir', outputDir], { cwd: project, env: cliEnv() });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('exit', (exitCode) => resolve({ code: exitCode, stdout }));
    });
    assert.equal(result.code, 2, code);
    const summary = json<AuditSummary>(result.stdout);
    assert.equal(summary.errors[0]?.code, code);
    assert.match(summary.errors[0]?.message ?? '', /sandbox/);
  }
});

test('dev-server caches written to node_modules stay in the disposable copy', () => {
  // Every audit above started the gate server, which writes node_modules/.cache like Vite does.
  assert.equal(existsSync(join(ROOT, 'node_modules', '.cache', 'pw-audit-gate')), false);
});
