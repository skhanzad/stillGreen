import type { Attempt, AttemptStatus, Candidate, Verdict } from '../types.ts';

export interface Classification {
  verdict: Verdict;
  reason: string;
  failure: string | null;
  failureLine: number | null;
}

export interface ClassifyInput {
  candidate: Candidate;
  expectedStatus: string;
  baseline: Attempt[];
  instrumented: Attempt | null;
  replay: Attempt[];
  editProblems: string[];
  /** Why the instrumented copy could not be prepared, if it could not. */
  instrumentationProblems?: string[];
  /** Lines in the test that hold an awaited user action or an assertion. */
  actionLines: ReadonlySet<number>;
}

const statusList = (attempts: Attempt[]): string => attempts.map((attempt) => attempt.status).join(', ');
const firstLine = (text: string): string => (text.split('\n').find((line) => line.trim() !== '') ?? text).trim();

/** "getByRole('listbox') was not visible at line 20" from a Playwright assertion message. */
export function describeFailure(attempt: Attempt): string {
  const failure = attempt.failure;
  if (!failure) return attempt.infraError ?? attempt.status;
  const where = failure.line !== null ? ` at line ${failure.line}` : '';
  const locator = failure.message.match(/Locator:\s*(.+)/)?.[1]?.trim();
  const expected = failure.message.match(/Expected(?: string| pattern)?:\s*(.+)/)?.[1]?.trim();
  const timeout = failure.message.match(/Timeout:\s*(\d+)ms/)?.[1];
  if (locator && expected) {
    const after = timeout ? ` (waited ${timeout}ms)` : '';
    return `${locator} did not become ${expected.replace(/^"|"$/g, '')}${where}${after}`;
  }
  return `${firstLine(failure.message).replace(/^Error:\s*/, '')}${where}`;
}

function baselineProblem(attempts: Attempt[], expectedStatus: string): string | null {
  if (expectedStatus !== 'passed') return `The test is declared to end as "${expectedStatus}" (test.fail/skip/fixme), so a removal cannot be judged.`;
  if (attempts.length < 2) return 'The baseline did not complete two runs.';
  const statuses = attempts.map((attempt) => attempt.status);
  if (statuses.every((status) => status === 'passed')) return null;
  const infra = attempts.find((attempt) => attempt.infraError);
  if (statuses.includes('passed')) return `The baseline is flaky (${statusList(attempts)}). A flaky baseline cannot support a finding.`;
  if (infra) return `The baseline could not run: ${infra.infraError}`;
  if (statuses.every((status) => status === 'skipped')) return 'The baseline was skipped.';
  const failure = attempts[0]?.failure;
  return `The unmodified test already fails (${statusList(attempts)})${failure?.line ? ` at line ${failure.line}` : ''}. Fix the test before auditing it.`;
}

const UNUSABLE: AttemptStatus[] = ['infra_error', 'run_timeout', 'unmatched', 'interrupted', 'skipped'];
/** Failures that say the environment broke, not that the app misbehaved. Never evidence of a dependency. */
export const INFRA_FAILURE = /net::ERR_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|has been closed|Target closed|Browser closed|Protocol error|crashed/i;

export function classify(input: ClassifyInput): Classification {
  const { candidate, replay } = input;
  const inconclusive = (reason: string): Classification => ({ verdict: 'inconclusive', reason, failure: null, failureLine: null });

  const baseline = baselineProblem(input.baseline, input.expectedStatus);
  if (baseline) return inconclusive(baseline);
  if (input.instrumentationProblems && input.instrumentationProblems.length > 0) {
    return inconclusive(`The instrumented copy could not be prepared: ${input.instrumentationProblems.join('; ')}.`);
  }
  const instrumented = input.instrumented;
  if (!instrumented || instrumented.status !== 'passed') {
    return inconclusive(`The instrumented baseline did not pass (${instrumented?.status ?? 'not run'}). Instrumentation changed behavior or the test is flaky.`);
  }
  if (!instrumented.executedCandidates.includes(candidate.id)) {
    return inconclusive('The statement never executed during the baseline (dead or conditional code), so removing it proves nothing.');
  }
  if (input.editProblems.length > 0) return inconclusive(`The replay edit could not be verified: ${input.editProblems.join('; ')}.`);
  if (replay.length < 2) return inconclusive('The replay did not complete two runs.');

  const unusable = replay.find((attempt) => UNUSABLE.includes(attempt.status));
  if (unusable) {
    return inconclusive(`A replay run could not be evaluated (${unusable.status}${unusable.infraError ? `: ${unusable.infraError}` : ''}).`);
  }
  const missedNoop = replay.find((attempt) => attempt.reachedNoop !== true);
  if (missedNoop) {
    return inconclusive(`A replay run ${missedNoop.status} before reaching the removed statement, so the outcome is unrelated to it.`);
  }
  const statuses = replay.map((attempt) => attempt.status);
  if (statuses.every((status) => status === 'passed')) {
    return { verdict: 'no_dependency_observed', reason: 'The test still passed twice with the statement removed.', failure: null, failureLine: null };
  }
  if (statuses.includes('passed')) return inconclusive(`The replay outcome is inconsistent (${statusList(replay)}).`);
  const infra = replay.find((attempt) => INFRA_FAILURE.test(attempt.failure?.message ?? ''));
  if (infra) return inconclusive(`A replay failed with an infrastructure error, not an app assertion: ${firstLine(infra.failure?.message ?? '').slice(0, 200)}`);

  const lines = replay.map((attempt) => attempt.failure?.line ?? null);
  const [first, second] = lines;
  if (first === null || first === undefined || second === null || second === undefined) {
    return inconclusive('A replay failure could not be located in the test file.');
  }
  if (first !== second) return inconclusive(`The replay runs failed at different lines (${first} and ${second}).`);
  if (first <= candidate.location.endLine) {
    return inconclusive(`The replay failed at line ${first}, which is not downstream of the removed statement (line ${candidate.location.line}).`);
  }
  if (!input.actionLines.has(first)) {
    return inconclusive(`The replay failed at line ${first}, which is not an assertion or user action in the test.`);
  }
  const description = describeFailure(replay[0]!);
  return {
    verdict: 'confirmed_dependency',
    reason: `Baseline passed twice. With line ${candidate.location.line} removed, the test failed twice at the same assertion or action (line ${first}).`,
    failure: description,
    failureLine: first,
  };
}
