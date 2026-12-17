import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReport } from '../../src/report/html.ts';
import { renderText } from '../../src/report/text.ts';
import { validateSummary } from '../../src/schema/validate.ts';
import type { AuditSummary, Finding } from '../../src/types.ts';

const evil = `</script><script>alert(1)</script><img src=x onerror=alert(2)>`;

function summary(): AuditSummary {
  const finding: Finding = {
    id: 'demo-1', test: evil, titlePath: [evil], project: 'chromium', file: 'tests/demo.spec.ts', line: 3, column: 3, endLine: 3, testLine: 1,
    kind: 'dom-mutation', statement: 'await page.evaluate(() => { document.body.innerHTML = "x"; });', fingerprint: '0123456789abcdef',
    baseline: ['passed', 'passed'], replay: ['failed', 'failed'], failure: evil, failureLine: 4, verdict: 'confirmed_dependency',
    reason: evil, approved: false, approval: null, evidence: ['demo-1/replay-1/video.webm'], patch: '--- a\n+++ b\n@@ -2,3 +2,3 @@\n-x\n+y',
    attempts: [{
      phase: 'baseline', attempt: 1, status: 'passed', durationMs: 10, exitCode: 0, executedCandidates: [], reachedNoop: null, failure: null, infraError: null,
      evidence: { dir: 'test-x/baseline-1', log: 'test-x/baseline-1/playwright.log', video: 'javascript:alert(3)', trace: null, screenshot: null },
      timeline: [{ title: evil, category: 'expect', line: 4, atMs: 5, durationMs: 1, failed: false }],
    }],
  };
  return {
    schemaVersion: 1, tool: { name: 'stillgreen', version: '0.0.0' }, command: 'audit', runId: '20260101T000000Z-abcdef', complete: true,
    exitCode: 1, status: 'confirmed_dependency', headline: evil, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z',
    elapsedMs: 1000, runDir: '.pw-audit/runs/20260101T000000Z-abcdef', report: 'report.html',
    versions: { pwAudit: '0.0.0', node: 'v24', playwright: '1.66.0', typescript: '6.0.3', os: 'test' },
    selection: { files: ['tests/demo.spec.ts'], project: 'chromium', grep: evil, tests: [{ title: evil, file: 'tests/demo.spec.ts', line: 1 }] },
    settings: { runTimeoutMs: 1000, budgetMs: 1000, maxCandidates: 10, workers: 1, retries: 0, attemptsPerPhase: 2 },
    coverage: { filesScanned: 1, testsSelected: 1, testsWithCandidates: 1, candidatesFound: 1, candidatesEvaluated: 1, candidatesOmitted: 0, confirmed: 1, approved: 0, noDependency: 0, inconclusive: 0, reviewItems: 0, unsupportedItems: 0, ignoredReadOnly: 0, runsExecuted: 5 },
    findings: [finding], reviewItems: [], omitted: [], staleApprovals: [], errors: [], notices: [],
  };
}

test('user-controlled content is escaped everywhere in the HTML report', () => {
  const html = renderReport(summary(), { sources: new Map([['tests/demo.spec.ts', `test('${evil}', async () => {\n  x;\n  await page.evaluate(() => {});\n  ${evil}\n});`]]) });
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.equal((html.match(/<script/g) ?? []).length, 2, 'only the JSON data block and the inline player script');
  assert.doesNotMatch(html, /src="javascript:/, 'evidence links cannot carry URL schemes');
  assert.doesNotMatch(html.slice(html.indexOf('id="pw-audit-data"')), /<\/script><script>alert/, 'JSON data cannot break out of its script tag');
});

test('the synthetic summary matches the schema and the text summary is plain', () => {
  const doc = summary();
  doc.findings[0]!.attempts[0]!.evidence.video = 'test-x/baseline-1/video.webm';
  assert.deepEqual(validateSummary(doc), { valid: true, errors: [] });
  assert.match(renderText(doc), /CONFIRMED DEPENDENCY {2}demo-1 {2}tests\/demo\.spec\.ts:3/);
});

test('schema rejects absolute or escaping evidence paths and unknown fields', () => {
  const doc = summary() as unknown as { findings: Array<{ evidence: string[] }>; extra?: boolean };
  doc.findings[0]!.evidence = ['/etc/passwd'];
  assert.equal(validateSummary(doc).valid, false);
  doc.findings[0]!.evidence = ['../outside.webm'];
  assert.equal(validateSummary(doc).valid, false);
  const extra = summary() as unknown as Record<string, unknown>;
  extra.surprise = true;
  assert.equal(validateSummary(extra).valid, false);
});
