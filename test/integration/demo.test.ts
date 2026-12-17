import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateSummary } from '../../src/schema/validate.ts';
import type { AuditSummary } from '../../src/types.ts';
import { DEMO, json, runCli, tempDir, treeHash } from './helpers.ts';

const out = tempDir('pw-audit-demo-');
const audit = (spec: string) => runCli(DEMO, ['audit', spec, '--project', 'chromium', '--json', '--output-dir', out]);
const before = treeHash(DEMO);

test('broken dropdown: confirmed dependency on the injection at line 14, failing at line 20 (exit 1)', async () => {
  const result = await audit('tests/dropdown.spec.ts');
  assert.equal(result.code, 1, result.stderr);
  const summary = json<AuditSummary>(result.stdout);
  assert.deepEqual(validateSummary(summary), { valid: true, errors: [] });
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.complete, true);
  assert.equal(summary.report, 'report.html');
  const finding = summary.findings[0]!;
  assert.equal(finding.id, 'dropdown-1');
  assert.equal(finding.test, 'checkout opens dropdown');
  assert.equal(finding.file, 'tests/dropdown.spec.ts');
  assert.equal(finding.line, 14);
  assert.equal(finding.kind, 'injected-event-handler');
  assert.deepEqual(finding.baseline, ['passed', 'passed']);
  assert.deepEqual(finding.replay, ['failed', 'failed']);
  assert.equal(finding.failureLine, 20);
  assert.match(finding.failure ?? '', /Shipping options.*did not become visible at line 20/);
  assert.equal(finding.verdict, 'confirmed_dependency');
  assert.equal(finding.approved, false);
  const runDir = join(DEMO, summary.runDir);
  for (const evidence of finding.evidence) {
    assert.ok(!evidence.startsWith('/') && !evidence.includes('..'), `evidence path must be relative: ${evidence}`);
    assert.ok(existsSync(join(runDir, evidence)), `missing evidence ${evidence}`);
  }
  assert.ok(finding.evidence.some((path) => path.endsWith('baseline-1/video.webm')));
  assert.ok(finding.evidence.some((path) => path.endsWith('replay-1/video.webm')));
  // The persisted summary is the same document that was printed.
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')), summary);
  const html = readFileSync(join(runDir, 'report.html'), 'utf8');
  assert.match(html, /<video data-run="a" src="test-tests-dropdown-L6\/baseline-1\/video\.webm"/);
  assert.doesNotMatch(html, /<script[^>]+src=/, 'the report must not load external scripts');
  assert.doesNotMatch(html, /https?:\/\/(?!json-schema)/, 'the report must not reference remote URLs');
});

test('report command prints the latest local HTML path without opening a browser', async () => {
  const result = await runCli(DEMO, ['report', '--output-dir', out]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout.trim(), /runs\/[0-9TZ]+-[0-9a-f]{6}\/report\.html$/);
});

test('fixed dropdown: no dependency observed (exit 0)', async () => {
  const result = await audit('tests/dropdown-fixed.spec.ts');
  assert.equal(result.code, 0, result.stderr);
  const summary = json<AuditSummary>(result.stdout);
  assert.equal(summary.findings[0]?.verdict, 'no_dependency_observed');
  assert.deepEqual(summary.findings[0]?.replay, ['passed', 'passed']);
  assert.equal(summary.complete, true);
});

test('clean control: no candidates, no Playwright test runs beyond listing (exit 0)', async () => {
  const result = await audit('tests/clean.spec.ts');
  assert.equal(result.code, 0, result.stderr);
  const summary = json<AuditSummary>(result.stdout);
  assert.equal(summary.findings.length, 0);
  assert.equal(summary.coverage.candidatesFound, 0);
  assert.equal(summary.coverage.runsExecuted, 1);
});

test('intentional mock: listed for review, never an accusation (exit 0)', async () => {
  const result = await audit('tests/mock.spec.ts');
  assert.equal(result.code, 0, result.stderr);
  const summary = json<AuditSummary>(result.stdout);
  assert.equal(summary.findings.length, 0);
  assert.equal(summary.reviewItems[0]?.kind, 'network-mock');
  assert.equal(summary.reviewItems[0]?.category, 'review');
});

test('the working tree is unchanged by audits (outputs went to --output-dir)', () => {
  assert.equal(treeHash(DEMO), before);
});
