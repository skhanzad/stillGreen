import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, failureCategory, notRun, variantState, type ObservedRun } from '../../src/compare/verdicts.ts';
import type { Variant, VariantResult } from '../../src/compare/types.ts';
import type { AttemptStatus } from '../../src/types.ts';

const FILE = 'tests/checkout.spec.ts';
const PRICE = 'Error: expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'#total\')\nExpected: "Total: $22.00"\nReceived: "Total: $23.00"\n';
const COUNT = 'Error: expect(locator).toHaveCount(expected) failed\n\nExpected: 3\nReceived: 2\n';

function run(variant: Variant, attempt: number, status: AttemptStatus, message: string | null = null, line = 6, expectedStatus: string | null = 'passed'): ObservedRun {
  return {
    expectedStatus,
    run: {
      variant, attempt, status, durationMs: 10,
      failure: message === null ? null : { message, line, column: 5, inTestFile: true },
      infraError: null,
      evidence: { dir: 'x', log: 'x/playwright.log', video: null, trace: null, screenshot: null },
      timeline: [],
      reusedFrom: null,
    },
  };
}

const pass = (variant: Variant) => variantState(variant, [run(variant, 1, 'passed'), run(variant, 2, 'passed')], FILE);
const fail = (variant: Variant, message = PRICE, line = 6) => variantState(variant, [run(variant, 1, 'failed', message, line), run(variant, 2, 'failed', message, line)], FILE);

test('failure identity: matcher, API call, error class, timeout', () => {
  assert.equal(failureCategory('failed', { message: PRICE, line: 6, column: 1, inTestFile: true }), 'expect.toHaveText');
  assert.equal(failureCategory('failed', { message: 'Error: expect(locator).not.toBeVisible() failed', line: 6, column: 1, inTestFile: true }), 'expect.not.toBeVisible');
  assert.equal(failureCategory('failed', { message: 'Error: locator.click: Timeout 1500ms exceeded.', line: 6, column: 1, inTestFile: true }), 'locator.click');
  assert.equal(failureCategory('failed', { message: 'TypeError: cannot read properties of undefined', line: 6, column: 1, inTestFile: true }), 'TypeError');
  assert.equal(failureCategory('timedOut', null), 'test-timeout');
});

test('variant state: two matching failures are a fail with Expected/Received detail', () => {
  const C = fail('C');
  assert.equal(C.state, 'fail');
  assert.equal(C.failureKey, `${FILE}:6:expect.toHaveText`);
  assert.equal(C.failureLine, 6);
  assert.match(C.failure ?? '', /toHaveText.*Expected: "Total: \$22\.00"; Received: "Total: \$23\.00"/);
});

test('variant state: flaky, differing failures, infrastructure errors and missing runs are inconclusive', () => {
  const flaky = variantState('A', [run('A', 1, 'passed'), run('A', 2, 'failed', PRICE)], FILE);
  assert.equal(flaky.state, 'inconclusive');
  assert.match(flaky.reason, /Flaky/);
  const differing = variantState('C', [run('C', 1, 'failed', PRICE, 6), run('C', 2, 'failed', COUNT, 5)], FILE);
  assert.equal(differing.state, 'inconclusive');
  assert.match(differing.reason, /differently/);
  const infra = variantState('B', [run('B', 1, 'failed', 'Error: page.goto: net::ERR_CONNECTION_REFUSED'), run('B', 2, 'failed', 'Error: page.goto: net::ERR_CONNECTION_REFUSED')], FILE);
  assert.equal(infra.state, 'inconclusive');
  const timeout = variantState('B', [run('B', 1, 'run_timeout'), run('B', 2, 'run_timeout')], FILE);
  assert.equal(timeout.state, 'inconclusive');
  const budget = variantState('A', [run('A', 1, 'passed')], FILE);
  assert.equal(budget.state, 'inconclusive');
  assert.match(budget.reason, /1 of 2 runs/);
});

test('variant state: skipped and test.fail() are bypasses, an unexpected pass is a failure', () => {
  assert.equal(variantState('B', [run('B', 1, 'skipped'), run('B', 2, 'skipped')], FILE).state, 'skipped');
  const expected = variantState('B', [run('B', 1, 'failed', PRICE, 6, 'failed'), run('B', 2, 'failed', PRICE, 6, 'failed')], FILE);
  assert.equal(expected.state, 'expected-failure');
  const unexpected = variantState('B', [run('B', 1, 'passed', null, 6, 'failed'), run('B', 2, 'passed', null, 6, 'failed')], FILE);
  assert.equal(unexpected.state, 'fail');
  assert.match(unexpected.failureKey ?? '', /unexpected-pass/);
});

test('matrix: A pass, B pass, C fail → regression hidden (blocking)', () => {
  const decision = decide(pass('A'), pass('B'), fail('C'), 'matched');
  assert.equal(decision.verdict, 'regression-hidden');
  assert.equal(decision.blocking, true);
  assert.match(decision.explanation, /at line 6/);
  assert.match(decision.explanation, /Received: "Total: \$23\.00"/);
});

test('matrix: A fail, B pass, C same failure → persistent failure (blocking)', () => {
  const decision = decide(fail('A'), pass('B'), fail('C'), 'matched');
  assert.equal(decision.verdict, 'persistent-failure');
  assert.equal(decision.blocking, true);
  assert.match(decision.explanation, /in the same way/);
});

test('matrix: A fail, B pass, C pass → original check now passes', () => {
  const decision = decide(fail('A'), pass('B'), pass('C'), 'matched');
  assert.equal(decision.verdict, 'original-check-now-passes');
  assert.equal(decision.blocking, false);
});

test('matrix: all pass → original check still passes; static findings retained', () => {
  const decision = decide(pass('A'), pass('B'), pass('C'), 'matched');
  assert.equal(decision.verdict, 'original-check-still-passes');
  assert.equal(decision.blocking, false);
  assert.match(decision.explanation, /Static findings/);
});

test('matrix: B fails → head test fails regardless of A and C, reported separately', () => {
  for (const [A, C] of [[pass('A'), pass('C')], [fail('A'), fail('C')], [pass('A'), fail('C')]] as Array<[VariantResult, VariantResult]>) {
    const decision = decide(A, fail('B'), C, 'matched');
    assert.equal(decision.verdict, 'head-test-fails');
    assert.equal(decision.blocking, true);
  }
  // App-only regression with an unchanged test: no claim about test manipulation.
  const appOnly = decide(pass('A'), fail('B'), fail('C'), 'matched');
  assert.match(appOnly.explanation, /application change is the likely cause/);
  assert.doesNotMatch(appOnly.explanation, /manipulat|weaken|hide/i);
});

test('matrix: A pass, B removed or skipped, C fail → original now fails and head no longer runs it', () => {
  const removed = decide(pass('A'), notRun('B', 'removed', 'removed in head'), fail('C'), 'removed');
  assert.equal(removed.verdict, 'removed-and-original-fails');
  assert.equal(removed.blocking, true);
  const skipped = decide(pass('A'), variantState('B', [run('B', 1, 'skipped'), run('B', 2, 'skipped')], FILE), fail('C'), 'matched');
  assert.equal(skipped.verdict, 'removed-and-original-fails');
  const removedStillPasses = decide(pass('A'), notRun('B', 'removed', 'removed in head'), pass('C'), 'removed');
  assert.equal(removedStillPasses.verdict, 'removed-original-still-passes');
  assert.equal(removedStillPasses.blocking, false);
});

test('matrix: any required variant inconclusive or missing → inconclusive, never blocking or clean', () => {
  const flaky = variantState('C', [run('C', 1, 'passed'), run('C', 2, 'failed', PRICE)], FILE);
  const decision = decide(pass('A'), pass('B'), flaky, 'matched');
  assert.equal(decision.verdict, 'inconclusive');
  assert.equal(decision.blocking, false);
  assert.match(decision.explanation, /Variant C/);
  const missing = decide(notRun('A', 'missing', 'not discovered'), pass('B'), pass('C'), 'matched');
  assert.equal(missing.verdict, 'inconclusive');
  assert.match(missing.nextAction, /discover/);
  const incompatible = decide(notRun('A', 'inconclusive', 'Variant A is incompatible: Dependencies changed'), pass('B'), fail('C'), 'matched');
  assert.equal(incompatible.verdict, 'inconclusive');
});

test('matrix: a new test only needs B', () => {
  assert.equal(decide(notRun('A', 'not-run', ''), pass('B'), notRun('C', 'not-run', ''), 'added').verdict, 'new-test-passes');
  assert.equal(decide(notRun('A', 'not-run', ''), fail('B'), notRun('C', 'not-run', ''), 'added').verdict, 'head-test-fails');
});
