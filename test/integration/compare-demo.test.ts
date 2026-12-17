import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary } from '../../src/compare/types.ts';
import { cliEnv, ROOT, tempDir } from './helpers.ts';

/** The offline compare demo: a green pull request, then what compare finds, then a verified fix. */
test('compare demo: green PR → removed check, hidden regressions and a mock dependency (exit 1) → real fix verified (exit 0)', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const work = join(tempDir('pw-audit-compare-demo-'), 'repo');
  const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn('bash', [join(ROOT, 'scripts', 'compare-demo.sh'), work], { env: cliEnv() });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stdout += chunk; });
    child.on('exit', (code) => resolve({ code, stdout }));
  });
  assert.equal(result.code, 0, result.stdout.slice(-3000));
  assert.match(result.stdout, /2 passed/);
  assert.match(result.stdout, /✓ playwright test on the pull request: exit 0/);
  assert.match(result.stdout, /✓ compare finds the removed check, the hidden regression and the mock dependency: exit 1/);
  assert.match(result.stdout, /✓ compare verifies the fix against the original tests: exit 0/);
  const runs = join(work, '.pw-audit', 'runs');
  const summaries = readdirSync(runs).sort().map((dir) => JSON.parse(readFileSync(join(runs, dir, 'summary.json'), 'utf8')) as CompareSummary);
  assert.equal(summaries.length, 2);
  const [pr, fix] = summaries as [CompareSummary, CompareSummary];
  for (const summary of summaries) assert.deepEqual(validateCompareSummary(summary).errors, []);
  assert.deepEqual(pr.findings.map((finding) => finding.rule).sort(), ['assertion-removed', 'mock-added']);
  assert.deepEqual(pr.outcomes.map((outcome) => outcome.verdict), ['regression-hidden', 'regression-hidden']);
  assert.deepEqual(pr.mockExperiments.map((item) => item.verdict), ['confirmed_dependency']);
  assert.deepEqual(fix.outcomes.map((outcome) => outcome.verdict), ['original-check-still-passes', 'original-check-still-passes']);
  assert.equal(fix.exitCode, 0);
});
