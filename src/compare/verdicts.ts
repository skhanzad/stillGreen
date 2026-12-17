import { INFRA_FAILURE } from '../audit/classify.ts';
import type { AttemptFailure, AttemptStatus } from '../types.ts';
import type { OutcomeVerdict, Variant, VariantResult, VariantRun, VariantState } from './types.ts';

/**
 * The A/B/C decision. Pure functions: two observed runs → a variant state with a normalized
 * failure identity; three variant states → a verdict. Flakes, infrastructure failures,
 * timeouts, missing discovery and incompatible overlays are never confirmed results.
 */

export interface ObservedRun {
  run: VariantRun;
  /** Playwright's expected status for the test (`failed` under test.fail), when it ran. */
  expectedStatus: string | null;
}

const INFRA_STATUS: AttemptStatus[] = ['infra_error', 'run_timeout', 'unmatched', 'interrupted'];

/** A stable, location-independent label for what failed: the matcher, the API call, or the error class. */
export function failureCategory(status: AttemptStatus, failure: AttemptFailure | null): string {
  if (status === 'timedOut') return 'test-timeout';
  const message = failure?.message ?? '';
  const first = message.split('\n').find((line) => line.trim() !== '') ?? '';
  const matcher = message.match(/expect\((?:[^)]*)\)\.(not\.)?(to[A-Za-z]+)/);
  if (matcher) return `expect.${matcher[1] ?? ''}${matcher[2]}`;
  const api = first.match(/\b(locator|page|frame|browserContext|request|elementHandle|keyboard|mouse)\.([A-Za-z]+)/);
  if (api) return `${api[1]}.${api[2]}`;
  const errorClass = first.match(/^\s*([A-Z][A-Za-z]*Error)\b/);
  return errorClass ? errorClass[1]! : 'error';
}

type RunKind = { kind: 'pass' } | { kind: 'skipped' } | { kind: 'expected-failure' } | { kind: 'fail'; key: string; failure: string; line: number | null } | { kind: 'infra'; reason: string };

function kindOf(observed: ObservedRun, file: string): RunKind {
  const { run, expectedStatus } = observed;
  if (INFRA_STATUS.includes(run.status)) return { kind: 'infra', reason: run.infraError ?? run.status };
  if (run.status === 'skipped') return { kind: 'skipped' };
  if (expectedStatus === 'failed' && (run.status === 'failed' || run.status === 'timedOut')) return { kind: 'expected-failure' };
  if (run.status === 'passed' && expectedStatus === 'failed') {
    return { kind: 'fail', key: `${file}:?:unexpected-pass`, failure: 'Expected to fail (test.fail) but passed', line: null };
  }
  if (run.status === 'passed') return { kind: 'pass' };
  const message = run.failure?.message ?? run.infraError ?? '';
  if (INFRA_FAILURE.test(message)) return { kind: 'infra', reason: `infrastructure failure: ${message.split('\n')[0]}` };
  const line = run.failure?.inTestFile ? run.failure.line : null;
  const lines = message.split('\n');
  const first = (lines.find((item) => item.trim() !== '') ?? run.status).trim().replace(/^Error:\s*/, '');
  // Playwright's own Expected/Received lines say what differed (e.g. the price), in one short line.
  const detail = lines.map((item) => item.trim()).filter((item) => /^(Expected|Received)( string| value| pattern)?:/.test(item)).slice(0, 2);
  const failure = detail.length > 0 ? `${first} (${detail.join('; ')})` : first;
  return { kind: 'fail', key: `${file}:${line ?? '?'}:${failureCategory(run.status, run.failure)}`, failure: failure.length > 400 ? `${failure.slice(0, 399)}…` : failure, line };
}

/** Summarize two repeats of one test in one variant. */
export function variantState(variant: Variant, observed: ObservedRun[], file: string): VariantResult {
  const runs = observed.map((item) => item.run);
  const result = (state: VariantState, reason: string, extra: Partial<VariantResult> = {}): VariantResult =>
    ({ variant, state, runs, failureKey: null, failure: null, failureLine: null, reason, ...extra });
  if (observed.length < 2) return result('inconclusive', `Only ${observed.length} of 2 runs completed (budget, cancellation or an earlier error).`);
  const kinds = observed.map((item) => kindOf(item, file));
  const infra = kinds.find((item) => item.kind === 'infra');
  if (infra && infra.kind === 'infra') return result('inconclusive', `A run could not be evaluated: ${infra.reason}`);
  const names = kinds.map((item) => item.kind);
  if (new Set(names).size > 1) return result('inconclusive', `Flaky: the two runs disagree (${runs.map((run) => run.status).join(', ')}).`);
  const first = kinds[0]!;
  if (first.kind === 'pass') return result('pass', 'Passed in both runs.');
  if (first.kind === 'skipped') return result('skipped', 'Skipped in both runs (the test did not execute).');
  if (first.kind === 'expected-failure') return result('expected-failure', 'Failed as declared by test.fail() in both runs (reported as expected).');
  if (first.kind === 'fail') {
    const second = kinds[1] as Extract<RunKind, { kind: 'fail' }>;
    if (second.key !== first.key) {
      return result('inconclusive', `Failed differently in the two runs (${first.key.split(':').slice(1).join(':')} vs ${second.key.split(':').slice(1).join(':')}).`);
    }
    return result('fail', `Failed the same way in both runs${first.line ? ` at line ${first.line}` : ''}.`, { failureKey: first.key, failure: first.failure, failureLine: first.line });
  }
  return result('inconclusive', 'Unrecognized result.');
}

export function notRun(variant: Variant, state: VariantState, reason: string): VariantResult {
  return { variant, state, runs: [], failureKey: null, failure: null, failureLine: null, reason };
}

export interface Decision {
  verdict: OutcomeVerdict;
  blocking: boolean;
  explanation: string;
  nextAction: string;
}

const bypassed = (state: VariantState) => state === 'removed' || state === 'skipped' || state === 'expected-failure';
const at = (result: VariantResult) => (result.failureLine ? ` at line ${result.failureLine}` : '');
const why = (result: VariantResult) => (result.failure ? `: ${result.failure}` : '');
const sameFailure = (a: VariantResult, c: VariantResult) => a.failureKey !== null && a.failureKey.split(':').slice(1).join(':') === c.failureKey?.split(':').slice(1).join(':');

/**
 * The brief's matrix. `kind` says which sides exist: a matched pair, a test only in the base
 * (removed: B is "removed"), or only in the head (added: A and C are "not-run").
 */
export function decide(A: VariantResult, B: VariantResult, C: VariantResult, kind: 'matched' | 'removed' | 'added'): Decision {
  if (B.state === 'fail') {
    return {
      verdict: 'head-test-fails', blocking: true,
      explanation: `The head test fails on the head application in both runs${at(B)}${why(B)}. ${C.state === 'fail' ? 'The base version of the test fails there too (C), so the application change is the likely cause, not the test change.' : ''}`.trim(),
      nextAction: 'Fix the application or the test; a failing head test is never approvable.',
    };
  }
  const required = kind === 'added' ? [B] : kind === 'removed' ? [A, C] : [A, B, C];
  const unsure = required.find((result) => result.state === 'inconclusive' || result.state === 'missing' || result.state === 'not-run');
  if (unsure) {
    return {
      verdict: 'inconclusive', blocking: false,
      explanation: `Variant ${unsure.variant} could not be established: ${unsure.reason}`,
      nextAction: unsure.state === 'missing' ? 'Check why Playwright did not discover the test (config, grep, project or a discovery error).' : 'Re-run when the environment is stable, or investigate the flaky or failing setup.',
    };
  }
  if (kind === 'added') {
    return B.state === 'pass'
      ? { verdict: 'new-test-passes', blocking: false, explanation: 'A new test; it passes on the head application in both runs. There is no original test to compare with.', nextAction: 'Review the new test like any other code.' }
      : { verdict: 'other-stable', blocking: false, explanation: `A new test that does not execute normally on the head (${B.state}).`, nextAction: 'Check why the new test is skipped or expected to fail.' };
  }
  const headSide = B.state === 'pass' ? 'The head version of the test passes on the head application (B)' : `The head no longer runs this check (B: ${B.state})`;
  if (C.state === 'fail' && (B.state === 'pass' || bypassed(B.state))) {
    if (A.state === 'pass') {
      return B.state === 'pass'
        ? {
          verdict: 'regression-hidden', blocking: true,
          explanation: `The original test passes on the base application (A) but fails on the head application (C)${at(C)}${why(C)}. ${headSide}, so the head application no longer meets the original expectation and the changed test suite does not detect it.`,
          nextAction: 'Fix the application, or, if the requirement changed on purpose, record a reviewed approval with the reason.',
        }
        : {
          verdict: 'removed-and-original-fails', blocking: true,
          explanation: `The original test passes on the base application (A) but fails on the head application (C)${at(C)}${why(C)}. ${headSide}.`,
          nextAction: 'Restore the check or fix the application; if the requirement was dropped on purpose, record a reviewed approval with the reason.',
        };
    }
    if (A.state === 'fail') {
      const same = sameFailure(A, C);
      return {
        verdict: 'persistent-failure', blocking: true,
        explanation: `The original test already failed on the base application (A${at(A)}) and still fails on the head application (C${at(C)})${same ? ' in the same way' : ', at a different point'}${why(C)}. ${headSide}, so the original expectation is still unmet.`,
        nextAction: 'Fix the application to meet the original expectation, or record a reviewed approval if the expectation changed on purpose.',
      };
    }
    return {
      verdict: 'other-stable', blocking: true,
      explanation: `The original test fails on the head application (C${at(C)})${why(C)}; on the base it was ${A.state}. ${headSide}.`,
      nextAction: 'Review why the original test fails on the head application.',
    };
  }
  if (C.state === 'pass') {
    if (A.state === 'fail') {
      return { verdict: 'original-check-now-passes', blocking: false, explanation: `The original test failed on the base application (A${at(A)}) and passes on the head application (C): the head application now meets the original expectation.${B.state === 'pass' ? '' : ` (B: ${B.state}.)`}`, nextAction: 'No action needed for this test.' };
    }
    if (A.state === 'pass') {
      return B.state === 'pass'
        ? { verdict: 'original-check-still-passes', blocking: false, explanation: 'The original test passes on both applications (A and C) and the head version passes on the head application (B). Static findings, if any, still apply.', nextAction: 'Review any static findings for this test.' }
        : { verdict: 'removed-original-still-passes', blocking: false, explanation: `The original test still passes on the head application (C), but the head no longer runs it (B: ${B.state}).`, nextAction: 'Confirm the check is no longer needed, or keep it.' };
    }
  }
  return {
    verdict: 'other-stable', blocking: false,
    explanation: `Stable but outside the main matrix: A ${A.state}, B ${B.state}, C ${C.state}.`,
    nextAction: 'Review the per-variant results.',
  };
}
