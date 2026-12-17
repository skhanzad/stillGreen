import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, describeFailure } from '../../src/audit/classify.ts';
import type { Attempt, AttemptStatus, Candidate } from '../../src/types.ts';

const candidate: Candidate = {
  id: 'demo-1', file: 'tests/demo.spec.ts', kind: 'injected-event-handler',
  location: { line: 14, column: 3, endLine: 17, endColumn: 6 }, start: 0, end: 10, snippet: 'await page.evaluate(...)',
  fingerprint: '0123456789abcdef', signals: [], test: { title: 't', titlePath: ['t'], line: 6, column: 1 }, receiver: 'page',
};

function attempt(phase: Attempt['phase'], status: AttemptStatus, extra: Partial<Attempt> = {}): Attempt {
  return {
    phase, attempt: 1, status, durationMs: 100, exitCode: 0, executedCandidates: phase === 'instrumented' ? ['demo-1'] : [],
    reachedNoop: phase === 'replay' ? true : null, failure: null, infraError: null,
    evidence: { dir: 'x', log: 'x/playwright.log', video: 'x/video.webm', trace: null, screenshot: null }, timeline: [], ...extra,
  };
}
const fail = (line: number, message = 'Error: expect(locator).toBeVisible() failed\nLocator: getByRole(\'listbox\')\nExpected: visible\nTimeout: 3000ms') =>
  ({ failure: { message, line, column: 5, inTestFile: true } });
const base = {
  candidate, expectedStatus: 'passed', editProblems: [] as string[], actionLines: new Set([19, 20, 21]),
  baseline: [attempt('baseline', 'passed'), attempt('baseline', 'passed')], instrumented: attempt('instrumented', 'passed'),
};

test('two baseline passes + two matching downstream failures = confirmed dependency', () => {
  const result = classify({ ...base, replay: [attempt('replay', 'failed', fail(20)), attempt('replay', 'failed', fail(20))] });
  assert.equal(result.verdict, 'confirmed_dependency');
  assert.equal(result.failureLine, 20);
  assert.equal(result.failure, "getByRole('listbox') did not become visible at line 20 (waited 3000ms)");
});

test('two replay passes = no dependency observed', () => {
  assert.equal(classify({ ...base, replay: [attempt('replay', 'passed'), attempt('replay', 'passed')] }).verdict, 'no_dependency_observed');
});

const inconclusiveCases: Array<[string, Partial<typeof base> & { replay?: Attempt[] }, RegExp]> = [
  ['flaky baseline', { baseline: [attempt('baseline', 'passed'), attempt('baseline', 'failed', fail(9))] }, /flaky/],
  ['failing baseline', { baseline: [attempt('baseline', 'failed', fail(9)), attempt('baseline', 'failed', fail(9))] }, /already fails/],
  ['skipped baseline', { baseline: [attempt('baseline', 'skipped'), attempt('baseline', 'skipped')] }, /skipped/],
  ['expected failure (test.fail)', { expectedStatus: 'failed' }, /declared/],
  ['statement never executed', { instrumented: attempt('instrumented', 'passed', { executedCandidates: [] }) }, /never executed/],
  ['instrumentation changed behavior', { instrumented: attempt('instrumented', 'failed') }, /instrumented baseline did not pass/],
  ['inconsistent replay', { replay: [attempt('replay', 'failed', fail(20)), attempt('replay', 'passed')] }, /inconsistent/],
  ['different failure lines', { replay: [attempt('replay', 'failed', fail(20)), attempt('replay', 'failed', fail(21))] }, /different lines/],
  ['failure before the removed statement', { replay: [attempt('replay', 'failed', { ...fail(8), reachedNoop: false }), attempt('replay', 'failed', { ...fail(8), reachedNoop: false })] }, /before reaching/],
  ['failure not at an action or assertion', { replay: [attempt('replay', 'failed', fail(18)), attempt('replay', 'failed', fail(18))] }, /not an assertion or user action/],
  ['replay infrastructure error', { replay: [attempt('replay', 'infra_error', { infraError: 'web server crashed' }), attempt('replay', 'failed', fail(20))] }, /web server crashed/],
  ['replay timeout', { replay: [attempt('replay', 'run_timeout'), attempt('replay', 'run_timeout')] }, /run_timeout/],
  ['edit not verified', { editProblems: ['line count changed'] }, /could not be verified/],
  ['only one replay', { replay: [attempt('replay', 'failed', fail(20))] }, /two runs/],
];

for (const [name, override, reason] of inconclusiveCases) {
  test(`inconclusive, never confirmed: ${name}`, () => {
    const replay = override.replay ?? [attempt('replay', 'failed', fail(20)), attempt('replay', 'failed', fail(20))];
    const result = classify({ ...base, ...override, replay });
    assert.equal(result.verdict, 'inconclusive');
    assert.match(result.reason, reason);
  });
}

test('describeFailure falls back to the first message line', () => {
  assert.equal(describeFailure(attempt('replay', 'failed', fail(7, 'Error: boom\n  at x'))), 'boom at line 7');
});

test('infrastructure errors at a downstream line are never evidence of a dependency', () => {
  const crash = 'Error: page.click: Target page, context or browser has been closed';
  const result = classify({ ...base, replay: [attempt('replay', 'failed', fail(20, crash)), attempt('replay', 'failed', fail(20, crash))] });
  assert.equal(result.verdict, 'inconclusive');
  assert.match(result.reason, /infrastructure error/);
});

test('an instrumentation that could not be prepared makes the candidate inconclusive', () => {
  const result = classify({ ...base, instrumented: null, instrumentationProblems: ['instrumentation introduced a syntax error'],
    replay: [attempt('replay', 'failed', fail(20)), attempt('replay', 'failed', fail(20))] });
  assert.equal(result.verdict, 'inconclusive');
  assert.match(result.reason, /could not be prepared: instrumentation introduced a syntax error/);
});
