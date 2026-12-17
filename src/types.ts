/** Shared data model. Everything in AuditSummary is serialized and validated against schema/audit-summary.schema.json. */

export const SCHEMA_VERSION = 1 as const;

/** Exit codes, in the order of precedence used for mixed results: 2 > 1 > 3 > 0. */
export const EXIT = {
  clean: 0,
  confirmed: 1,
  error: 2,
  incomplete: 3,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** 1-based line/column positions, matching Playwright and editors. */
export interface SourceLocation {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

/** A test declaration found in the AST: `test('title', async ({ page }) => { ... })`. */
export interface TestRef {
  title: string;
  titlePath: string[];
  line: number;
  column: number;
}

/** Eligible patch kinds: standalone, awaited `page.evaluate` statements that change the page. */
export type CandidateKind =
  | 'injected-event-handler'
  | 'function-override'
  | 'dom-mutation'
  | 'state-mutation'
  | 'synthetic-event';

export interface Candidate {
  id: string;
  file: string;
  kind: CandidateKind;
  location: SourceLocation;
  /** Character offsets of the whole statement in the original source. */
  start: number;
  end: number;
  snippet: string;
  fingerprint: string;
  signals: string[];
  test: TestRef;
  /** Source text of the page the statement evaluates on (e.g. `page`); the no-op keeps one round trip to it. */
  receiver: string;
}

/** Things surfaced for a human, never replayed. `unsupported` items make the audit incomplete. */
export type ReviewKind =
  | 'network-mock'
  | 'init-script'
  | 'forced-action'
  | 'script-tag'
  | 'exposed-binding'
  | 'value-producing-evaluate'
  | 'non-awaited-evaluate'
  | 'ambiguous-evaluate'
  | 'hook-evaluate'
  | 'other-evaluate'
  | 'helper-indirection'
  | 'custom-fixture'
  | 'unrecognized-test';
export type ReviewCategory = 'review' | 'unsupported';

export interface ReviewItem {
  id: string;
  file: string;
  kind: ReviewKind;
  category: ReviewCategory;
  location: SourceLocation;
  snippet: string;
  reason: string;
  test: string | null;
  /** Line of the enclosing test declaration (null for file-level items such as fixtures). */
  testLine: number | null;
}

export interface IgnoredItem {
  file: string;
  location: SourceLocation;
  snippet: string;
  reason: string;
}

export interface ScanResult {
  file: string;
  tests: TestRef[];
  candidates: Candidate[];
  reviewItems: ReviewItem[];
  ignored: IgnoredItem[];
  parseErrors: string[];
}

export type Phase = 'baseline' | 'instrumented' | 'replay';

/**
 * Outcome of one Playwright run of one test.
 * passed/failed/timedOut/skipped/interrupted come from Playwright.
 * run_timeout: pw-audit killed the run. infra_error: the run could not execute the test
 * (load error, web server failure, missing browser). unmatched: the expected test did not run.
 */
export type AttemptStatus =
  | 'passed'
  | 'failed'
  | 'timedOut'
  | 'skipped'
  | 'interrupted'
  | 'run_timeout'
  | 'infra_error'
  | 'unmatched';

export interface TimelineEvent {
  title: string;
  category: string;
  line: number | null;
  /** Milliseconds from the start of the video. */
  atMs: number;
  durationMs: number;
  failed: boolean;
}

export interface AttemptFailure {
  message: string;
  line: number | null;
  column: number | null;
  inTestFile: boolean;
}

export interface Attempt {
  phase: Phase;
  attempt: number;
  status: AttemptStatus;
  durationMs: number;
  exitCode: number | null;
  executedCandidates: string[];
  reachedNoop: boolean | null;
  failure: AttemptFailure | null;
  infraError: string | null;
  evidence: {
    dir: string;
    log: string;
    video: string | null;
    trace: string | null;
    screenshot: string | null;
  };
  timeline: TimelineEvent[];
}

export type Verdict = 'confirmed_dependency' | 'no_dependency_observed' | 'inconclusive' | 'not_evaluated';

export interface Approval {
  file: string;
  test: string;
  fingerprint: string;
  reason: string;
}

export interface Finding {
  id: string;
  test: string;
  titlePath: string[];
  project: string;
  file: string;
  line: number;
  column: number;
  endLine: number;
  testLine: number;
  kind: CandidateKind;
  statement: string;
  fingerprint: string;
  baseline: AttemptStatus[];
  replay: AttemptStatus[];
  failure: string | null;
  failureLine: number | null;
  verdict: Verdict;
  reason: string;
  approved: boolean;
  approval: { reason: string } | null;
  evidence: string[];
  patch: string;
  attempts: Attempt[];
}

export interface OmittedCandidate {
  candidateId: string;
  file: string;
  line: number;
  test: string;
  reason: string;
}

export interface AuditErrorRecord {
  code: string;
  message: string;
}

export interface Coverage {
  filesScanned: number;
  testsSelected: number;
  testsWithCandidates: number;
  candidatesFound: number;
  candidatesEvaluated: number;
  candidatesOmitted: number;
  confirmed: number;
  approved: number;
  noDependency: number;
  inconclusive: number;
  reviewItems: number;
  unsupportedItems: number;
  ignoredReadOnly: number;
  runsExecuted: number;
}

export interface AuditSummary {
  schemaVersion: typeof SCHEMA_VERSION;
  tool: { name: string; version: string };
  command: 'audit';
  runId: string;
  complete: boolean;
  exitCode: ExitCode;
  status: 'clean' | 'confirmed_dependency' | 'incomplete' | 'error';
  headline: string;
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  runDir: string;
  report: string | null;
  versions: { pwAudit: string; node: string; playwright: string | null; typescript: string; os: string };
  selection: {
    files: string[];
    project: string | null;
    grep: string | null;
    tests: Array<{ title: string; file: string; line: number }>;
  };
  settings: {
    runTimeoutMs: number;
    budgetMs: number;
    maxCandidates: number;
    workers: 1;
    retries: 0;
    attemptsPerPhase: 2;
  };
  coverage: Coverage;
  findings: Finding[];
  reviewItems: ReviewItem[];
  omitted: OmittedCandidate[];
  staleApprovals: Approval[];
  errors: AuditErrorRecord[];
  notices: string[];
}
