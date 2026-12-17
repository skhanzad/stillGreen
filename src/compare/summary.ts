import { arch, platform, release } from 'node:os';
import { relative } from 'node:path';
import ts from 'typescript';
import { EXIT, type ExitCode } from '../types.ts';
import { clean, redact, toPosix } from '../util/text.ts';
import { TOOL_NAME, TOOL_VERSION } from '../version.ts';
import { gitVersion } from './git.ts';
import {
  COMPARE_SCHEMA_VERSION, type ApprovalReport, type CheckReport, type CompareInputs, type CompareSummary, type Exclusion, type FileChange,
  type IdentityIssue, type MockExperiment, type MockRegistration, type RuntimeOutcome, type Span, type StaticFinding, type TestPair,
  type VariantManifest,
} from './types.ts';

const MAX_TESTS = 1000;
const MAX_FINDINGS = 500;
const NOTICES = [
  'Evidence (videos, traces, logs, manifests) stays on this machine under runDir. pw-audit uploads nothing.',
  'Recordings and traces contain whatever the tests typed or displayed; review them before sharing.',
  'Anything an AI agent reads from this summary or the evidence can enter that agent provider\'s session.',
];

export interface CompareSettings {
  projectRoot: string;
  mode: 'static' | 'full';
  strict: boolean;
  base: string;
  head: string | null;
  mergeBase: boolean;
  scope: string[];
  project: string | null;
  grep: string | null;
  config: string | null;
  runTimeoutMs: number;
  budgetMs: number;
  maxTests: number;
  maxCandidates: number;
}

type ErrorRecord = { code: string; message: string; exitCode: ExitCode };

const redactSpan = (span: Span | null): Span | null => (span ? { ...span, snippet: redact(span.snippet) } : null);

/** Accumulates compare results and decides the exit code: 2 > 1 > 3 > 0. */
export class CompareSummaryBuilder {
  readonly startedMs = Date.now();
  private readonly startedAt = new Date().toISOString();
  private readonly settings: CompareSettings;
  private readonly runId: string;
  private readonly runDir: string;
  inputs: CompareInputs;
  checks: CompareSummary['checks'];
  files: FileChange[] = [];
  exclusions: Exclusion[] = [];
  tests: TestPair[] = [];
  identityIssues: IdentityIssue[] = [];
  findings: StaticFinding[] = [];
  outcomes: RuntimeOutcome[] = [];
  mocks: MockRegistration[] = [];
  mockExperiments: MockExperiment[] = [];
  variants: VariantManifest[] = [];
  omitted: CompareSummary['omitted'] = [];
  approvals: ApprovalReport = { source: 'none', applied: [], new: [], invalidated: [], stale: [] };
  playwright: string | null = null;
  predictedRuns = 0;
  runsExecuted = 0;
  runsReused = 0;
  private errors: ErrorRecord[] = [];
  private notices: string[] = [];
  private interrupted = false;

  constructor(settings: CompareSettings, runId: string, runDir: string) {
    this.settings = settings;
    this.runId = runId;
    this.runDir = runDir;
    const unresolved = (ref: string | null) => ({ ref, kind: ref === null ? 'worktree' as const : 'commit' as const, commit: null, tree: null });
    this.inputs = {
      projectDir: '', base: unresolved(settings.base), head: unresolved(settings.head), effectiveBase: { commit: null, mergeBase: settings.mergeBase },
      worktreeDigest: null, scope: settings.scope, project: settings.project, grep: settings.grep, config: settings.config, testRoots: [],
    };
    const pending = (reason: string): CheckReport => ({ state: 'incomplete', reason });
    this.checks = {
      static: pending('Not started.'),
      original: settings.mode === 'static' ? { state: 'disabled', reason: 'Static mode (--static): no test was run; the application was not verified.' } : pending('Not started.'),
      mocks: { state: 'disabled', reason: 'Mock replay is opt-in (--replay-mocks with --mock-origin).' },
    };
  }

  error(code: string, message: string, exitCode: ExitCode = EXIT.error): void {
    this.errors.push({ code, message: clean(message, 800), exitCode });
  }

  notice(text: string): void {
    if (!this.notices.includes(text)) this.notices.push(text);
  }

  omit(kind: 'test' | 'mock', id: string, reason: string): void {
    if (!this.omitted.some((entry) => entry.kind === kind && entry.id === id)) this.omitted.push({ kind, id, reason });
  }

  markInterrupted(): void {
    this.interrupted = true;
  }

  /** Blocking results that are not approved. Errors, failing head tests and unfinished work are never approvable. */
  blockers(): string[] {
    const out: string[] = [];
    for (const outcome of this.outcomes) {
      if (outcome.blocking && outcome.approval.status !== 'approved') out.push(`${outcome.verdict}: ${(outcome.head ?? outcome.base)!.titlePath.join(' > ')}`);
    }
    for (const experiment of this.mockExperiments) {
      if (experiment.verdict === 'confirmed_dependency' && experiment.approval.status !== 'approved') out.push(`mock dependency: ${experiment.mock.url}`);
    }
    if (this.settings.strict) {
      for (const finding of this.findings) {
        if (finding.priority === 'high' && finding.approval.status !== 'approved') out.push(`strict: ${finding.rule}`);
      }
    }
    return out;
  }

  /** Why the requested work did not finish. Shown independently of the exit code. */
  incompleteReasons(): string[] {
    const reasons: string[] = [];
    for (const [name, check] of Object.entries(this.checks)) {
      if (check.state === 'incomplete' || check.state === 'refused') reasons.push(`${name} check ${check.state}: ${check.reason}`);
    }
    const inconclusive = this.outcomes.filter((outcome) => outcome.verdict === 'inconclusive');
    if (inconclusive.length > 0) reasons.push(`${inconclusive.length} test outcome(s) inconclusive (${inconclusive[0]!.explanation})`);
    const mocks = this.mockExperiments.filter((item) => ['inconclusive', 'refused', 'omitted'].includes(item.verdict));
    if (mocks.length > 0) reasons.push(`${mocks.length} mock experiment(s) ${mocks.map((item) => item.verdict).filter((v, i, a) => a.indexOf(v) === i).join('/')}`);
    const omittedTests = this.omitted.filter((item) => item.kind === 'test');
    if (omittedTests.length > 0) reasons.push(`${omittedTests.length} test(s) omitted (${omittedTests[0]!.reason})`);
    if (this.settings.mode === 'full') {
      const blocking = this.identityIssues.filter((issue) => issue.blocksReplay);
      if (blocking.length > 0) reasons.push(`${blocking.length} test identity problem(s) prevent replay (${blocking[0]!.kind}: ${blocking[0]!.file}:${blocking[0]!.line})`);
    }
    if (this.interrupted) reasons.push('interrupted before finishing');
    return reasons;
  }

  build(report: string | null): CompareSummary {
    const finishedMs = Date.now();
    const blockers = this.errors.length > 0 ? [] : this.blockers();
    const incomplete = this.incompleteReasons();
    const fatal = this.errors.some((error) => error.exitCode === EXIT.error);
    const exitCode: ExitCode = fatal ? EXIT.error : blockers.length > 0 ? EXIT.confirmed : incomplete.length > 0 || this.errors.length > 0 ? EXIT.incomplete : EXIT.clean;
    const status: CompareSummary['status'] = fatal ? 'error' : blockers.length > 0 ? 'blocking' : exitCode === EXIT.incomplete ? 'incomplete' : 'clean';
    const tests = this.tests.slice(0, MAX_TESTS);
    const findings = this.findings.slice(0, MAX_FINDINGS).map((finding) => ({
      ...finding,
      before: redactSpan(finding.before),
      after: redactSpan(finding.after),
      explanation: redact(finding.explanation),
      evidence: finding.evidence.map(redact),
    }));
    const notices = [...NOTICES, ...this.notices];
    if (this.tests.length > MAX_TESTS) notices.push(`Only the first ${MAX_TESTS} of ${this.tests.length} tests are listed.`);
    if (this.findings.length > MAX_FINDINGS) notices.push(`Only the first ${MAX_FINDINGS} of ${this.findings.length} findings are listed.`);
    const high = this.findings.filter((finding) => finding.priority === 'high');
    const verified = this.outcomes.filter((outcome) => outcome.verdict !== 'inconclusive');
    return {
      schemaVersion: COMPARE_SCHEMA_VERSION,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      command: 'compare',
      runId: this.runId,
      mode: this.settings.mode,
      staticOnly: this.settings.mode === 'static',
      strict: this.settings.strict,
      complete: incomplete.length === 0 && this.errors.length === 0,
      exitCode,
      status,
      headline: this.headline(status, blockers, incomplete, high.length),
      startedAt: this.startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      elapsedMs: finishedMs - this.startedMs,
      runDir: toPosix(relative(this.settings.projectRoot, this.runDir)) || '.',
      report,
      versions: { pwAudit: TOOL_VERSION, node: process.version, git: gitVersion(), playwright: this.playwright, typescript: ts.version, os: `${platform()} ${release()} ${arch()}` },
      inputs: this.inputs,
      checks: this.checks,
      limits: {
        runTimeoutMs: this.settings.runTimeoutMs, budgetMs: this.settings.budgetMs, maxTests: this.settings.maxTests,
        maxCandidates: this.settings.maxCandidates, attemptsPerVariant: 2, workers: 1, retries: 0,
      },
      coverage: {
        filesChanged: this.files.filter((file) => file.status !== 'unchanged').length,
        specFilesInScope: this.files.filter((file) => file.inScope && file.role === 'spec').length,
        testsInScope: this.tests.length,
        testsAdded: this.tests.filter((test) => test.status === 'added').length,
        testsRemoved: this.tests.filter((test) => test.status === 'removed').length,
        testsEdited: this.tests.filter((test) => test.status === 'edited').length,
        testsRenamed: this.tests.filter((test) => test.status === 'renamed').length,
        testsUnchanged: this.tests.filter((test) => test.status === 'unchanged').length,
        staticFindings: this.findings.length,
        highPriority: high.length,
        testsVerified: verified.length,
        testsOmitted: this.omitted.filter((item) => item.kind === 'test').length,
        outcomesInconclusive: this.outcomes.length - verified.length,
        mocksFound: this.mocks.length,
        mocksSupported: this.mocks.filter((mock) => mock.eligibility === 'supported').length,
        mockExperiments: this.mockExperiments.length,
        predictedRuns: this.predictedRuns,
        runsExecuted: this.runsExecuted,
        runsReused: this.runsReused,
      },
      files: this.files,
      exclusions: this.exclusions,
      tests,
      identityIssues: this.identityIssues,
      findings,
      outcomes: this.outcomes,
      mocks: this.mocks,
      mockExperiments: this.mockExperiments,
      variants: this.variants,
      omitted: this.omitted,
      approvals: this.approvals,
      errors: this.errors.map(({ code, message }) => ({ code, message })),
      notices,
    };
  }

  private headline(status: CompareSummary['status'], blockers: string[], incomplete: string[], high: number): string {
    const staticOnly = this.settings.mode === 'static';
    const prefix = staticOnly ? 'Static review only, the application was not run. ' : '';
    if (status === 'error') return `Error: ${this.errors[0]!.message}`;
    const reviewNote = high > 0 ? ` ${high} high-priority static finding(s) to review${this.settings.strict ? '' : ' (not blocking without --strict)'}.` : '';
    if (status === 'blocking') {
      const counts = new Map<string, number>();
      for (const blocker of blockers) {
        const kind = blocker.split(':')[0]!;
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      const parts = [...counts].map(([kind, count]) => (kind === 'strict' ? `${count} unapproved high-priority static finding(s) under --strict` : `${count} ${kind}`));
      return `${prefix}Blocking: ${parts.join(', ')}.${incomplete.length > 0 ? ` Also incomplete: ${incomplete[0]}.` : ''}`;
    }
    if (status === 'incomplete') return `${prefix}Incomplete: ${incomplete[0]}${incomplete.length > 1 ? ` (+${incomplete.length - 1} more)` : ''}.${reviewNote}`;
    if (staticOnly) {
      const findings = this.findings.filter((finding) => finding.priority !== 'info').length;
      return findings === 0
        ? `${prefix}No weakened assertion, bypass or mock change found in ${this.tests.length} test(s) in scope.`
        : `${prefix}${findings} finding(s) in ${this.tests.length} test(s) in scope${high > 0 ? `, ${high} high priority${this.settings.strict ? '' : ' (not blocking without --strict)'}` : ''}.`;
    }
    const verified = this.outcomes.filter((outcome) => outcome.verdict !== 'inconclusive').length;
    return `${verified} test(s) verified against the base and head (A/B/C); no blocking result.${reviewNote}`;
  }
}
