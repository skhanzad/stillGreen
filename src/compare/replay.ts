import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BudgetExhausted, TrialRunner } from '../audit/trials.ts';
import { isAuditError } from '../errors.ts';
import type { PlaywrightInstall, ReportedResult } from '../runner/playwright.ts';
import type { Attempt } from '../types.ts';
import { establishContainment, type Containment } from './containment.ts';
import type { CompareContext } from './engine.ts';
import { digest } from './findings.ts';
import { disableMock, instrumentMock, mockPatch, MOCK_BLOCKED_MARKER, MOCK_HIT_MARKER, MOCK_NOOP_MARKER, MOCK_SEEN_MARKER } from './mocks.ts';
import { decideMock, type FulfilledRequest, type ReplayEvidence } from './mockverdict.ts';
import type { MockExperiment, MockRegistration, ObservedRequest, VariantRun } from './types.ts';
import { materializeVariant, type VariantPlan } from './variants.ts';
import type { ObservedRun } from './verdicts.ts';

/**
 * Opt-in mock dependency replay (`--replay-mocks --mock-origin ...`). For each supported
 * registration in a selected head test: the unchanged test twice, one instrumented run that proves
 * the registration fulfilled a request, then two replays with only that registration disabled.
 * Every run uses the head snapshot under OS-level network containment, with service workers
 * blocked. If containment cannot be proven, nothing runs and each experiment is refused.
 */

export interface ReplaySettings {
  configRel: string;
  install: PlaywrightInstall;
  project: string | null;
  stopped: string | null;
  headPlan: VariantPlan;
}

const ORDER: Record<MockRegistration['change'], number> = { added: 0, changed: 1, unchanged: 2 };

function markerPayloads(result: ReportedResult | null, marker: string, id: string): unknown[][] {
  const prefix = `${marker}:${id}:`;
  const out: unknown[][] = [];
  for (const chunk of result?.stdout ?? []) {
    for (const line of chunk.split('\n')) {
      const at = line.indexOf(prefix);
      if (at === -1) continue;
      try {
        const value = JSON.parse(line.slice(at + prefix.length)) as unknown;
        if (Array.isArray(value)) out.push(value);
      } catch {
        // A truncated or foreign line is ignored; missing evidence makes the experiment inconclusive.
      }
    }
  }
  return out;
}

function reached(result: ReportedResult | null, id: string): boolean {
  const marker = `${MOCK_NOOP_MARKER}:${id}`;
  return (result?.stdout ?? []).some((chunk) => chunk.split('\n').some((line) => line.includes(marker)));
}

const text = (value: unknown) => (typeof value === 'string' ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : null);

function observedRequests(result: ReportedResult | null, id: string): ObservedRequest[] {
  const requests: ObservedRequest[] = [];
  for (const [method, path, origin, status, extra] of markerPayloads(result, MOCK_SEEN_MARKER, id)) {
    const failed = num(status) === null;
    requests.push({
      method: text(method) ?? '?', path: text(path) ?? '?', origin: text(origin) ?? '?', status: num(status),
      provenance: failed ? 'failed' : 'local-service', contentType: failed ? null : text(extra), note: failed ? 'no response (connection failure)' : null,
    });
  }
  for (const [method, path, origin, status, extra] of markerPayloads(result, MOCK_BLOCKED_MARKER, id)) {
    const tag = text(extra) ?? 'blocked';
    requests.push({
      method: text(method) ?? '?', path: text(path) ?? '?', origin: text(origin) ?? '?', status: num(status),
      provenance: 'blocked', contentType: null,
      note: tag.startsWith('redirect:') ? `redirect to ${tag.slice('redirect:'.length)}` : 'destination not allowed',
    });
  }
  return requests;
}

function asRun(attempt: number, source: Attempt): VariantRun {
  return {
    variant: 'B', attempt, status: source.status, durationMs: source.durationMs, failure: source.failure, infraError: source.infraError,
    evidence: source.evidence, timeline: source.timeline, reusedFrom: null,
  };
}

function experiment(mock: MockRegistration, verdict: MockExperiment['verdict'], explanation: string, extra: Partial<MockExperiment> = {}): MockExperiment {
  return {
    id: `x-${mock.id.slice(2)}`, mock, verdict, baseline: [], instrumented: null, replay: [], fulfilled: [], observed: [],
    failure: null, failureLine: null, explanation, edit: '', containment: null,
    approval: { status: 'not-applicable', reason: null, change: digest(mock.id, mock.span.snippet).slice(0, 16) },
    ...extra,
  };
}

export async function runMockExperiments(context: CompareContext, settings: ReplaySettings): Promise<void> {
  const { options, builder, analysis, revisions } = context;
  const inScope = builder.mocks;
  const unsupported = inScope.filter((mock) => mock.eligibility !== 'supported').length;
  const reviewNote = unsupported > 0 ? ` ${unsupported} registration(s) are listed for review only (unsupported forms, with the reason for each).` : '';
  const ranked = inScope.filter((mock) => mock.eligibility === 'supported').sort((a, b) => ORDER[a.change] - ORDER[b.change]);
  if (ranked.length === 0) {
    builder.checks.mocks = { state: 'ran', reason: `No supported mock registration in the scoped head tests.${reviewNote}` };
    return;
  }
  const selected = ranked.slice(0, options.maxCandidates);
  for (const mock of ranked.slice(options.maxCandidates)) {
    builder.mockExperiments.push(experiment(mock, 'omitted', `--max-candidates ${options.maxCandidates} reached; this registration was not replayed.`));
    builder.omit('mock', mock.id, `--max-candidates ${options.maxCandidates} reached.`);
  }
  const explicit = options.mockOrigins.filter((origin) => origin !== 'self');
  const self = options.mockOrigins.includes('self');
  const finish = () => {
    const done = builder.mockExperiments.filter((item) => !['inconclusive', 'refused', 'omitted'].includes(item.verdict)).length;
    const total = builder.mockExperiments.length;
    builder.checks.mocks = done === total
      ? { state: 'ran', reason: `${total} supported registration(s) replayed under containment.${reviewNote}` }
      : { state: builder.mockExperiments.every((item) => item.verdict === 'refused') ? 'refused' : 'incomplete', reason: `${done} of ${total} supported registration(s) gave a result; the rest are inconclusive, refused or omitted.${reviewNote}` };
  };

  if (settings.stopped) {
    for (const mock of selected) builder.mockExperiments.push(experiment(mock, 'omitted', `Not replayed: ${settings.stopped}`));
    finish();
    return;
  }

  // A registration that names its destination must name an allowed one: refused before anything runs.
  const runnable: MockRegistration[] = [];
  for (const mock of selected) {
    if (mock.origin && !explicit.includes(mock.origin)) {
      builder.mockExperiments.push(experiment(mock, 'refused', `The mocked URL targets ${mock.origin}, which is not an allowed --mock-origin. Removing the mock would send the request there, so the experiment was not run and nothing was contacted. Allow it only if it is a disposable local service.`));
      continue;
    }
    runnable.push(mock);
  }
  if (runnable.length === 0) {
    finish();
    return;
  }

  const contained = await establishContainment();
  if (!contained.ok) {
    for (const mock of runnable) builder.mockExperiments.push(experiment(mock, 'refused', `Mock replay refused: ${contained.reason} Without enforced containment, removing a mock could let test or app code reach real services.`));
    builder.notice(`Mock replay was refused: ${contained.reason}`);
    finish();
    return;
  }
  const containment: Containment = contained.containment;
  // Per registration: 2 baselines, 1 instrumented run, 2 replays (fewer when unused); plus a listing when no project is known yet.
  const predicted = runnable.length * 5 + (settings.project === null ? 1 : 0);
  builder.predictedRuns += predicted;
  options.progress(`pw-audit compare: mock replay of ${runnable.length} registration(s) under ${containment.method} (outbound network denied except loopback; service workers blocked); up to ${predicted} more Playwright run(s).`);

  const runner = new TrialRunner({
    projectRoot: options.projectRoot, configRel: settings.configRel, install: settings.install, runDir: context.runDir, runId: context.runId,
    runTimeoutMs: options.runTimeoutMs, budgetMs: options.budgetMs, startedAt: builder.startedMs, passEnv: options.passEnv,
    outputDir: options.outputDir, signal: options.signal, progress: options.progress,
    materializer: (destination) => { materializeVariant(settings.headPlan, revisions, options.projectRoot, destination); },
    commandPrefix: containment.prefix,
    useOverrides: { serviceWorkers: 'block' },
  });
  let stopped: string | null = null;
  const guard = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BudgetExhausted) stopped = `the run budget (--budget ${Math.round(options.budgetMs / 1000)}s) was exhausted`;
      else if (isAuditError(error) && error.code === 'cancelled') stopped = 'the comparison was cancelled';
      else throw error;
      return null;
    }
  };

  try {
    let project = settings.project;
    if (project === null) {
      const files = [...new Set(runnable.map((mock) => mock.test.file))];
      const listing = await guard(() => runner.list(files, options.project, null, 'mocks/list'));
      const projects = [...new Set((listing?.doc?.listed ?? []).map((test) => test.project))];
      if (projects.length === 1) project = projects[0]!;
      else {
        const reason = projects.length === 0
          ? `Playwright did not list the tests with mocks under containment${stopped ? ` (${stopped})` : ''}.`
          : `Tests run in several Playwright projects (${projects.join(', ')}); pass --project <name>.`;
        for (const mock of runnable) builder.mockExperiments.push(experiment(mock, 'inconclusive', reason, { containment: containment.description }));
        finish();
        return;
      }
    }

    for (const mock of runnable) {
      if (stopped) {
        builder.mockExperiments.push(experiment(mock, 'omitted', `Not replayed: ${stopped}.`, { containment: containment.description }));
        continue;
      }
      const site = analysis.mockSites.get(mock.id);
      const source = site ? revisions.head.text(site.test.file) : null;
      if (!site || source === null) {
        builder.mockExperiments.push(experiment(mock, 'inconclusive', 'The registration could not be located in the head source.', { containment: containment.description }));
        continue;
      }
      const file = site.test.file;
      const expected = { file, line: site.test.line, project };
      const label = `mocks/${mock.id}`;
      const name = site.test.titlePath.join(' › ');
      const write = (content: string) => (copyRoot: string) => writeFileSync(join(copyRoot, ...file.split('/')), content);
      const edit = mockPatch(file, source, site.route, mock.id);
      writeFileSync(join(context.runDir, `${label.replace('/', '-')}.patch`), `${edit}\n`);

      const baseline: ObservedRun[] = [];
      for (let attempt = 1; attempt <= 2 && !stopped; attempt += 1) {
        const ran = await guard(() => runner.runOne(`${label}/baseline-${attempt}`, expected, null, `  mock ${mock.id} baseline ${attempt}/2 · ${name}`));
        if (ran) baseline.push({ run: asRun(attempt, ran.attempt), expectedStatus: ran.result?.expectedStatus ?? null });
      }
      let instrumented: { observed: ObservedRun; hits: FulfilledRequest[] } | null = null;
      if (!stopped && baseline.length === 2 && baseline.every((item) => item.run.status === 'passed')) {
        const ran = await guard(() => runner.runOne(`${label}/instrumented-1`, expected, write(instrumentMock(source, site.route, mock.id)), `  mock ${mock.id} instrumented · ${name}`));
        if (ran) {
          const hits = markerPayloads(ran.result, MOCK_HIT_MARKER, mock.id)
            .map(([method, path]) => ({ method: text(method) ?? '?', path: text(path) ?? '?' }))
            .filter((hit, index, all) => all.findIndex((other) => other.method === hit.method && other.path === hit.path) === index);
          instrumented = { observed: { run: asRun(1, ran.attempt), expectedStatus: ran.result?.expectedStatus ?? null }, hits };
        }
      }
      const replays: ReplayEvidence[] = [];
      if (instrumented && instrumented.hits.length > 0 && instrumented.observed.run.status === 'passed') {
        const disabled = disableMock(source, site.route, mock.id, { origins: explicit, self });
        for (let attempt = 1; attempt <= 2 && !stopped; attempt += 1) {
          const ran = await guard(() => runner.runOne(`${label}/replay-${attempt}`, expected, write(disabled), `  mock ${mock.id} replay ${attempt}/2 (registration disabled) · ${name}`));
          if (!ran) break;
          replays.push({ observed: { run: asRun(attempt, ran.attempt), expectedStatus: ran.result?.expectedStatus ?? null }, reached: reached(ran.result, mock.id), requests: observedRequests(ran.result, mock.id) });
        }
      }
      if (stopped && (baseline.length < 2 || (instrumented?.hits.length && replays.length < 2))) {
        builder.mockExperiments.push(experiment(mock, 'omitted', `Not finished: ${stopped}.`, {
          baseline: baseline.map((item) => item.run), instrumented: instrumented?.observed.run ?? null, replay: replays.map((item) => item.observed.run),
          containment: containment.description, edit,
        }));
        continue;
      }
      const decision = decideMock({ mock, baseline, instrumented, replays });
      builder.mockExperiments.push(experiment(mock, decision.verdict, decision.explanation, {
        baseline: baseline.map((item) => item.run),
        instrumented: instrumented?.observed.run ?? null,
        replay: replays.map((item) => item.observed.run),
        fulfilled: instrumented?.hits ?? [],
        observed: replays.map((item) => item.requests),
        failure: decision.failure,
        failureLine: decision.failureLine,
        edit,
        containment: containment.description,
        approval: {
          status: decision.verdict === 'confirmed_dependency' ? 'unapproved' : 'not-applicable',
          reason: null,
          change: digest(mock.id, mock.span.snippet).slice(0, 16),
        },
      }));
      options.progress(`pw-audit compare: mock ${mock.id} · ${decision.verdict}`);
    }
    if (stopped) builder.notice(`Mock replay stopped: ${stopped}.`);
    finish();
  } finally {
    builder.runsExecuted += runner.runsExecuted;
    runner.dispose();
  }
}
