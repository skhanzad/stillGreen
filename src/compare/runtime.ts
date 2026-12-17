import { BudgetExhausted, TrialRunner } from '../audit/trials.ts';
import { AuditError, isAuditError } from '../errors.ts';
import { locatePlaywright, type ListedTest } from '../runner/playwright.ts';
import type { Attempt } from '../types.ts';
import { escapeRegExp } from '../util/text.ts';
import type { CompareContext, RuntimeStage } from './engine.ts';
import { digest, identityOf } from './findings.ts';
import { runMockExperiments } from './replay.ts';
import type { MatchedTest } from './static.ts';
import type { ModelTest } from './testmodel.ts';
import type { RuntimeOutcome, Variant, VariantResult, VariantRun } from './types.ts';
import { materializeVariant, planVariants, type VariantPlan } from './variants.ts';
import { decide, notRun, variantState, type ObservedRun } from './verdicts.ts';

/**
 * Before/after verification. For every selected test: A (base app + base test), B (head app +
 * head test) and C (head app + base test tree), two runs each, one worker, no retries, a fresh
 * copy and port per run. Identical snapshots share runs instead of repeating them.
 */

const PRIORITY = { high: 0, review: 1 } as const;

/** Most informative tests first: those with high or review findings, then edited, removed, added, unchanged. */
function rank(context: CompareContext): MatchedTest[] {
  const { analysis } = context;
  const score = new Map<string, number>();
  for (const finding of analysis.findings) {
    if (finding.priority === 'info') continue;
    for (const test of finding.tests) {
      const key = `${test.file}::${test.titlePath.join(' > ')}`;
      score.set(key, Math.min(score.get(key) ?? 9, PRIORITY[finding.priority]));
    }
  }
  const statusScore: Record<string, number> = { edited: 2, removed: 2, renamed: 3, added: 4, unchanged: 5 };
  const keyOf = (test: ModelTest | null) => (test ? `${test.file}::${test.titlePath.join(' > ')}` : '');
  const of = (item: MatchedTest) => Math.min(score.get(keyOf(item.head)) ?? 9, score.get(keyOf(item.base)) ?? 9, statusScore[item.pair.status] ?? 6);
  return [...analysis.matched].sort((a, b) => of(a) - of(b));
}

function variantRun(variant: Variant, attempt: number, source: Attempt): VariantRun {
  return {
    variant, attempt, status: source.status, durationMs: source.durationMs, failure: source.failure, infraError: source.infraError,
    evidence: source.evidence, timeline: source.timeline, reusedFrom: null,
  };
}

interface Snapshot {
  plan: VariantPlan;
  runner: TrialRunner | null;
  listed: Map<string, ListedTest[]> | null;
  listError: string | null;
}

export const compareRuntime: RuntimeStage = async (context) => {
  const { options, builder, revisions, inventory } = context;
  builder.checks.original = { state: 'incomplete', reason: 'Not finished.' };
  const configRel = inventory.configRel;
  if (!configRel || !revisions.head.has(configRel)) {
    throw new AuditError('config-missing', 'No playwright.config.* found in the head revision. Run from the Playwright project directory or pass --config <file>.');
  }
  const install = locatePlaywright(options.projectRoot);
  builder.playwright = install.version;
  const plans = planVariants(revisions.base, revisions.head, inventory, context.runDir);
  for (const notice of plans.notices) builder.notice(notice);
  builder.variants = [plans.A.record, plans.B.record, plans.C.record];
  const appChanged = plans.A.record.digest !== plans.C.record.digest;

  // ---------------------------------------------------------------- selection
  const blocking = new Map<string, string>();
  for (const issue of builder.identityIssues) if (issue.blocksReplay) blocking.set(`${issue.side}:${issue.file}:${issue.line}`, `${issue.kind}: ${issue.reason}`);
  const selected: MatchedTest[] = [];
  let unaffected = 0;
  for (const item of rank(context)) {
    if (!appChanged && item.pair.status === 'unchanged' && item.pair.changes.length === 0) {
      unaffected += 1;
      continue;
    }
    const issue = (item.base && blocking.get(`base:${item.base.file}:${item.base.line}`)) || (item.head && blocking.get(`head:${item.head.file}:${item.head.line}`));
    if (issue) {
      builder.omit('test', item.pair.id, `Cannot be run by location: ${issue}`);
      continue;
    }
    if (selected.length >= options.maxTests) {
      builder.omit('test', item.pair.id, `--max-tests ${options.maxTests} reached; this test was not verified.`);
      continue;
    }
    selected.push(item);
  }
  if (unaffected > 0) builder.notice(`${unaffected} unchanged test(s) were not re-run: neither they, their hooks and helpers, nor the application changed.`);

  // ---------------------------------------------------------------- snapshots (one per distinct digest)
  const byDigest = new Map<string, Snapshot>();
  const snapshotFor = (plan: VariantPlan): Snapshot => {
    const existing = byDigest.get(plan.record.digest);
    if (existing) return existing;
    const created: Snapshot = { plan, runner: null, listed: null, listError: null };
    byDigest.set(plan.record.digest, created);
    return created;
  };
  const plansByVariant: Record<Variant, VariantPlan> = { A: plans.A, B: plans.B, C: plans.C };
  const slotTests = new Map<string, Set<string>>();
  const needed = new Set<string>();
  const want = (variant: Variant, test: ModelTest | null) => {
    if (!test || plansByVariant[variant].record.incompatible) return;
    if (variant === 'C' && plans.C.blockedSpecs.has(test.file)) return;
    const snap = snapshotFor(plansByVariant[variant]);
    const files = slotTests.get(snap.plan.record.digest) ?? new Set<string>();
    files.add(test.file);
    slotTests.set(snap.plan.record.digest, files);
    needed.add(`${snap.plan.record.digest}|${test.file}:${test.line}`);
  };
  for (const item of selected) {
    want('A', item.base);
    want('B', item.head);
    want('C', item.base);
  }
  builder.predictedRuns = byDigest.size + needed.size * 2;
  options.progress(`pw-audit compare: ${selected.length} test(s) to verify in ${byDigest.size} distinct snapshot(s); predicted Playwright runs: ${builder.predictedRuns} (2 per variant, identical variants shared).`);

  const grep = options.grep ? escapeRegExp(options.grep) : null;
  let stopped: string | null = null;
  const prepare = async (snap: Snapshot, label: string): Promise<Snapshot> => {
    if (snap.runner || snap.listError) return snap;
    const variants = (['A', 'B', 'C'] as const).filter((variant) => plansByVariant[variant].record.digest === snap.plan.record.digest).join('=');
    options.progress(`pw-audit compare: writing variant ${variants} (${snap.plan.record.files} files from Git objects)…`);
    snap.runner = new TrialRunner({
      projectRoot: options.projectRoot, configRel, install, runDir: context.runDir, runId: context.runId, runTimeoutMs: options.runTimeoutMs,
      budgetMs: options.budgetMs, startedAt: builder.startedMs, passEnv: options.passEnv, outputDir: options.outputDir, signal: options.signal,
      progress: options.progress,
      materializer: (destination) => {
        const skipped = materializeVariant(snap.plan, revisions, options.projectRoot, destination);
        for (const item of skipped) builder.notice(`Variant ${variants}: skipped ${item}.`);
      },
    });
    const files = [...(slotTests.get(snap.plan.record.digest) ?? [])];
    const listing = await snap.runner.list(files, options.project, grep, `list-${label}`);
    if (!listing.doc || listing.timedOut) {
      snap.listError = `Playwright could not list the tests of variant ${variants} (${listing.timedOut ? 'timed out' : `exit ${listing.exitCode}`}); see ${listing.logFile}.`;
      return snap;
    }
    if (listing.doc.errors.length > 0 && listing.doc.listed.length === 0) {
      snap.listError = `Test discovery failed in variant ${variants}: ${listing.doc.errors[0]!.message.split('\n')[0]}`;
      return snap;
    }
    snap.listed = new Map();
    for (const test of listing.doc.listed) {
      const key = `${test.file}:${test.line}`;
      snap.listed.set(key, [...(snap.listed.get(key) ?? []), test]);
    }
    return snap;
  };

  // ---------------------------------------------------------------- runs
  /** Budget exhaustion and cancellation stop the remaining work; they are reported, never fatal. */
  const guard = async <T>(work: () => Promise<T>, variant: Variant): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BudgetExhausted) {
        stopped = `The run budget (--budget ${Math.round(options.budgetMs / 1000)}s) was exhausted before variant ${variant} finished.`;
        return null;
      }
      if (isAuditError(error) && error.code === 'cancelled') {
        stopped = 'The comparison was cancelled.';
        return null;
      }
      throw error;
    }
  };
  const cache = new Map<string, VariantResult>();
  let project: string | null = options.project;
  const runSlot = async (variant: Variant, test: ModelTest, pairId: string): Promise<VariantResult> => {
    const plan = plansByVariant[variant];
    if (plan.record.incompatible) return notRun(variant, 'inconclusive', `Variant ${variant} is incompatible: ${plan.record.incompatible}`);
    if (variant === 'C' && plans.C.blockedSpecs.has(test.file)) return notRun('C', 'inconclusive', plans.C.blockedSpecs.get(test.file)!);
    if (stopped) return notRun(variant, 'inconclusive', stopped);
    const snap = await guard(() => prepare(snapshotFor(plan), variant), variant);
    if (!snap) return notRun(variant, 'inconclusive', stopped ?? 'Stopped.');
    if (snap.listError) return notRun(variant, 'inconclusive', snap.listError);
    const candidates = (snap.listed!.get(`${test.file}:${test.line}`) ?? []).filter((item) => project === null || item.project === project);
    if (candidates.length === 0) {
      return notRun(variant, 'missing', `Playwright did not discover ${test.file}:${test.line}${project ? ` in project "${project}"` : ''} in variant ${variant} (excluded by config, grep or project, or a discovery problem).`);
    }
    const projects = [...new Set(candidates.map((item) => item.project))];
    if (project === null) {
      if (projects.length > 1) throw new AuditError('project-required', `Tests run in several Playwright projects (${projects.join(', ')}); pass --project <name>.`);
      project = projects[0]!;
    }
    if (candidates.length > 1) return notRun(variant, 'inconclusive', `${candidates.length} tests are declared at ${test.file}:${test.line} (a loop or parameterized test); they cannot be told apart by location.`);
    const key = `${plan.record.digest}|${test.file}:${test.line}|${project}`;
    const cached = cache.get(key);
    if (cached) {
      builder.runsReused += cached.runs.length;
      return { ...cached, variant, runs: cached.runs.map((run) => ({ ...run, variant, reusedFrom: run.reusedFrom ?? cached.variant })) };
    }
    const observed: ObservedRun[] = [];
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const ran = await guard(() => snap.runner!.runOne(
        `tests/${pairId}/${variant}-${attempt}`, { file: test.file, line: test.line, project: project! }, null,
        `  ${variant} ${attempt}/2 · ${test.file}:${test.line} · ${test.titlePath.join(' › ')}`,
      ), variant);
      if (!ran) break;
      observed.push({ run: variantRun(variant, attempt, ran.attempt), expectedStatus: ran.result?.expectedStatus ?? null });
    }
    const state = variantState(variant, observed, test.file);
    if (observed.length === 2) cache.set(key, state);
    return state;
  };

  try {
    for (const item of selected) {
      if (stopped) {
        builder.omit('test', item.pair.id, stopped);
        continue;
      }
      const kind = item.base && item.head ? 'matched' : item.base ? 'removed' : 'added';
      const A = item.base ? await runSlot('A', item.base, item.pair.id) : notRun('A', 'not-run', 'The test does not exist in the base.');
      const B = item.head ? await runSlot('B', item.head, item.pair.id) : notRun('B', 'removed', 'The test was removed in the head; it is reported as a static finding.');
      const C = item.base ? await runSlot('C', item.base, item.pair.id) : notRun('C', 'not-run', 'The test does not exist in the base.');
      const decision = decide(A, B, C, kind);
      const approvable = decision.blocking && decision.verdict !== 'head-test-fails';
      const outcome: RuntimeOutcome = {
        id: `o-${digest(item.pair.id, project ?? '').slice(0, 12)}`,
        pairId: item.pair.id,
        project: project ?? '',
        base: item.base ? identityOf(item.base, project) : null,
        head: item.head ? identityOf(item.head, project) : null,
        A, B, C,
        verdict: decision.verdict,
        blocking: decision.blocking,
        explanation: decision.explanation,
        nextAction: decision.nextAction,
        approval: {
          status: approvable ? 'unapproved' : 'not-applicable',
          reason: null,
          change: digest(item.base?.declCanonical ?? '', item.head?.declCanonical ?? '').slice(0, 16),
        },
      };
      builder.outcomes.push(outcome);
      options.progress(`pw-audit compare: ${outcome.verdict} · ${(item.head ?? item.base)!.titlePath.join(' › ')} (A ${A.state} · B ${B.state} · C ${C.state})`);
    }
    if (stopped) builder.notice(stopped);
    const inconclusive = builder.outcomes.filter((outcome) => outcome.verdict === 'inconclusive').length;
    const omitted = builder.omitted.filter((item) => item.kind === 'test').length;
    builder.checks.original = inconclusive + omitted > 0 || stopped
      ? { state: 'incomplete', reason: `${builder.outcomes.length - inconclusive} of ${selected.length + omitted} test(s) verified; ${inconclusive} inconclusive, ${omitted} omitted${stopped ? `; ${stopped}` : ''}.` }
      : { state: 'ran', reason: `${builder.outcomes.length} test(s) verified in A/B/C${unaffected ? `; ${unaffected} unaffected unchanged test(s) not re-run` : ''}.` };

    // ---------------------------------------------------------------- optional mock replay
    if (options.replayMocks) {
      await runMockExperiments(context, { configRel, install, project, stopped, headPlan: plans.B });
    }
  } finally {
    for (const snap of byDigest.values()) {
      if (!snap.runner) continue;
      builder.runsExecuted += snap.runner.runsExecuted;
      snap.runner.dispose();
    }
  }
};
