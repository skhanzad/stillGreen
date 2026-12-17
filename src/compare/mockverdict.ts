import type { MockRegistration, MockVerdict, ObservedRequest } from './types.ts';
import { variantState, type ObservedRun } from './verdicts.ts';

/**
 * The mock-dependency decision. A dependency is confirmed only after two passing baselines, an
 * instrumented run proving the registration fulfilled the request, and two replays in which the
 * same method and path reached the allowed local service, got a response, and the test failed
 * the same way. Anything less is a specific weaker result, never a confirmation.
 */

export interface FulfilledRequest {
  method: string;
  path: string;
}

export interface ReplayEvidence {
  observed: ObservedRun;
  /** The disabled registration's replacement code executed. */
  reached: boolean;
  requests: ObservedRequest[];
}

export interface MockEvidence {
  mock: MockRegistration;
  baseline: ObservedRun[];
  instrumented: { observed: ObservedRun; hits: FulfilledRequest[] } | null;
  replays: ReplayEvidence[];
}

export interface MockDecision {
  verdict: MockVerdict;
  explanation: string;
  failure: string | null;
  failureLine: number | null;
}

const list = (requests: FulfilledRequest[]) => [...new Set(requests.map((request) => `${request.method} ${request.path}`))].join(', ');
const where = (mock: MockRegistration) => `${mock.receiver}.route(${mock.url}) at ${mock.span.file}:${mock.span.line}`;

export function decideMock(evidence: MockEvidence): MockDecision {
  const { mock } = evidence;
  const file = mock.test.file;
  const result = (verdict: MockVerdict, explanation: string, failure: string | null = null, failureLine: number | null = null): MockDecision => ({ verdict, explanation, failure, failureLine });

  const baseline = variantState('B', evidence.baseline, file);
  if (baseline.state !== 'pass') {
    return result('inconclusive', `The unchanged head test did not pass twice under containment (${baseline.reason}); a mock dependency can only be judged against a test that passes with the mock.`);
  }
  if (!evidence.instrumented) return result('inconclusive', 'The instrumented run did not complete.');
  const instrumented = evidence.instrumented.observed.run;
  if (instrumented.status !== 'passed') {
    return result('inconclusive', `The instrumented run (the unchanged test with a logging wrapper around the handler) did not pass (${instrumented.status}).`);
  }
  const hits = evidence.instrumented.hits;
  if (hits.length === 0) {
    return result('unused', `The registration ${where(mock)} never fulfilled a request in the instrumented run, so it does not affect this test as run. Unused is not a dependency.`);
  }
  if (evidence.replays.length < 2) return result('inconclusive', `Only ${evidence.replays.length} of 2 replays completed (budget, cancellation or an earlier error).`);
  for (const [index, replay] of evidence.replays.entries()) {
    if (!replay.reached) {
      return result('inconclusive', `In replay ${index + 1} the test stopped before reaching the disabled registration (${replay.observed.run.status}), so the replay says nothing about the mock.`);
    }
    const blocked = replay.requests.find((request) => request.provenance === 'blocked');
    if (blocked) {
      const redirect = blocked.note?.startsWith('redirect to ') ? ` (a ${blocked.status ?? ''} ${blocked.note})` : '';
      return result('inconclusive', `In replay ${index + 1}, ${blocked.method} ${blocked.origin}${blocked.path}${redirect} would have left the allowed local service; it was blocked, so nothing else was contacted. The requested replay is incomplete. Allow the destination with --mock-origin only if it is a disposable local service.`);
    }
    for (const hit of hits) {
      const served = replay.requests.find((request) => request.method === hit.method && request.path === hit.path && request.provenance === 'local-service');
      if (served) continue;
      const failed = replay.requests.find((request) => request.method === hit.method && request.path === hit.path && request.provenance === 'failed');
      return failed
        ? result('inconclusive', `In replay ${index + 1}, ${hit.method} ${hit.path} could not reach the local service at ${failed.origin} (connection failure: is the service running and allowed?). A connection failure is not evidence of a dependency.`)
        : result('inconclusive', `In replay ${index + 1}, ${hit.method} ${hit.path} (fulfilled by the mock in the instrumented run) never reached the local service, so the replay is not comparable.`);
    }
  }
  const replay = variantState('B', evidence.replays.map((item) => item.observed), file);
  const first = evidence.replays[0]!.requests.find((request) => request.provenance === 'local-service' && hits.some((hit) => hit.method === request.method && hit.path === request.path))!;
  const served = `${first.origin} answered ${first.status}${first.contentType ? ` (${first.contentType})` : ''}`;
  if (replay.state === 'pass') {
    return result('no_dependency_observed', `With ${where(mock)} removed, ${list(hits)} reached the local service (${served}) and the test passed in both replays: no dependency on the mock was observed for this test.`);
  }
  if (replay.state === 'fail') {
    return result(
      'confirmed_dependency',
      `The test passes with the mock, which fulfilled ${list(hits)}. With only ${where(mock)} removed, the same request reached the local service (${served}) and the test failed the same way in both replays${replay.failureLine ? ` at line ${replay.failureLine}` : ''}: ${replay.failure}. The mock supplies behavior the local service does not provide here. This shows the test depends on the mock; it does not by itself establish a product defect.`,
      replay.failure,
      replay.failureLine,
    );
  }
  return result('inconclusive', `The replays with the mock removed did not give a stable result: ${replay.reason}`);
}
