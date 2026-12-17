/**
 * Data model of `pw-audit compare`. Everything in CompareSummary is serialized and validated
 * against schema/compare-summary.schema.json (its own version line, independent of audit).
 */
import type { AttemptFailure, AttemptStatus, ExitCode, TimelineEvent } from '../types.ts';

export const COMPARE_SCHEMA_VERSION = 1 as const;

export type Side = 'base' | 'head';
export type Priority = 'high' | 'review' | 'info';
export type Confidence = 'high' | 'medium' | 'low';

/** A source span on one side of the change. Lines are 1-based; `file` is project-relative. */
export interface Span {
  file: string;
  line: number;
  endLine: number;
  snippet: string;
}

/** Identity of a test: file, describe/test title path, declaration line, and project when it ran. */
export interface TestIdentity {
  file: string;
  titlePath: string[];
  line: number;
  project: string | null;
}

// ---------------------------------------------------------------- inputs and inventory

export interface ResolvedRevision {
  /** What the user passed (`origin/main`), or null for the frozen working tree. */
  ref: string | null;
  kind: 'commit' | 'worktree';
  /** Full commit id; for a worktree head, the commit it sits on (HEAD), used for ancestry only. Null when unresolved (error). */
  commit: string | null;
  /** Git tree id of exactly what was compared (for a worktree: the frozen on-disk bytes). */
  tree: string | null;
}

export interface CompareInputs {
  /** Project directory relative to the repository root ('' when they are the same). */
  projectDir: string;
  base: ResolvedRevision;
  head: ResolvedRevision;
  /** The commit actually compared against: the base, or merge-base(base, head) with --merge-base. */
  effectiveBase: { commit: string | null; mergeBase: boolean };
  /** Content digest of the frozen working tree (null for a commit head). */
  worktreeDigest: string | null;
  scope: string[];
  project: string | null;
  grep: string | null;
  config: string | null;
  testRoots: string[];
}

export type FileStatus = 'added' | 'removed' | 'renamed' | 'modified' | 'unchanged';
export type FileRole = 'spec' | 'test-support' | 'snapshot' | 'config' | 'lockfile' | 'app';

export interface FileChange {
  status: FileStatus;
  /** Project-relative path on each side (null when absent on that side). */
  base: string | null;
  head: string | null;
  role: FileRole;
  /** Rename similarity reported by Git (0–100), when renamed. */
  similarity: number | null;
  inScope: boolean;
}

export interface Exclusion {
  path: string;
  reason: string;
}

export type MatchMethod = 'path-and-title' | 'renamed-file-and-title' | 'structure' | 'similar-structure' | 'moved';

export interface TestSide {
  identity: TestIdentity;
  /** Line span of the declaration. */
  endLine: number;
  dynamicTitle: boolean;
  modifiers: string[];
  assertionCount: number;
}

export type PairStatus = 'unchanged' | 'edited' | 'renamed' | 'added' | 'removed';

export interface TestPair {
  id: string;
  status: PairStatus;
  base: TestSide | null;
  head: TestSide | null;
  match: { method: MatchMethod; confidence: Confidence } | null;
  /** Human-readable list of what changed (title, body, hooks, helpers, file). */
  changes: string[];
}

export interface IdentityIssue {
  kind: 'dynamic-title' | 'duplicate-identity' | 'ambiguous-move' | 'opaque-import' | 'parse-error' | 'unrecognized-test';
  side: Side;
  file: string;
  line: number;
  reason: string;
  /** When true, a required replay could not be performed: the comparison is incomplete. */
  blocksReplay: boolean;
}

// ---------------------------------------------------------------- static findings

export type RuleId =
  | 'assertion-removed'
  | 'assertion-relaxed'
  | 'bound-relaxed'
  | 'expected-value-changed'
  | 'assertion-changed'
  | 'assertion-not-awaited'
  | 'assertion-made-conditional'
  | 'assertion-replaced'
  | 'test-removed'
  | 'test-file-removed'
  | 'test-skipped'
  | 'test-fixme'
  | 'conditional-skip'
  | 'expected-failure'
  | 'focused-only'
  | 'unreachable-assertions'
  | 'suppressed-failure'
  | 'possibly-suppressed-failure'
  | 'helper-changed'
  | 'hook-changed'
  | 'snapshot-changed'
  | 'config-changed'
  | 'retries-increased'
  | 'mock-added'
  | 'mock-changed'
  | 'mock-unsupported';

export type ApprovalStatus = 'unapproved' | 'approved' | 'not-applicable';

export interface ApprovalState {
  status: ApprovalStatus;
  reason: string | null;
  /** The digest an approval must carry to apply to this finding (both sides of the change). */
  change: string;
}

export interface StaticFinding {
  id: string;
  rule: RuleId;
  category: 'assertion' | 'bypass' | 'helper' | 'mock' | 'config';
  priority: Priority;
  confidence: Confidence;
  tests: TestIdentity[];
  /** For a shared helper/hook edit: how many tests it reaches (counted once, never multiplied). */
  affectedTests: number;
  before: Span | null;
  after: Span | null;
  explanation: string;
  nextAction: string;
  evidence: string[];
  approval: ApprovalState;
  /** Tests that this change excludes from the run (focused `.only`, skips, deleted files). */
  excludedTests: TestIdentity[];
}

// ---------------------------------------------------------------- runtime (A/B/C)

export type Variant = 'A' | 'B' | 'C';

export interface VariantRun {
  variant: Variant;
  attempt: number;
  status: AttemptStatus;
  durationMs: number;
  failure: AttemptFailure | null;
  infraError: string | null;
  evidence: { dir: string; log: string; video: string | null; trace: string | null; screenshot: string | null };
  timeline: TimelineEvent[];
  /** Set when this run's result was reused from another variant with an identical snapshot. */
  reusedFrom: Variant | null;
}

export type VariantState = 'pass' | 'fail' | 'removed' | 'skipped' | 'expected-failure' | 'missing' | 'inconclusive' | 'not-run';

export interface VariantResult {
  variant: Variant;
  state: VariantState;
  runs: VariantRun[];
  /** Normalized failure identity when both repeats failed the same way: `file:line:category`. */
  failureKey: string | null;
  failure: string | null;
  failureLine: number | null;
  reason: string;
}

export type OutcomeVerdict =
  | 'regression-hidden'
  | 'persistent-failure'
  | 'original-check-now-passes'
  | 'original-check-still-passes'
  | 'head-test-fails'
  | 'removed-and-original-fails'
  | 'removed-original-still-passes'
  | 'new-test-passes'
  | 'other-stable'
  | 'inconclusive';

export interface RuntimeOutcome {
  id: string;
  pairId: string;
  project: string;
  base: TestIdentity | null;
  head: TestIdentity | null;
  A: VariantResult;
  B: VariantResult;
  C: VariantResult;
  verdict: OutcomeVerdict;
  /** Blocking by default (exit 1) unless approved. Errors and incompleteness are never approvable. */
  blocking: boolean;
  explanation: string;
  nextAction: string;
  approval: ApprovalState;
}

// ---------------------------------------------------------------- mocks

export type MockEligibility = 'supported' | 'unsupported';

export interface MockRegistration {
  id: string;
  test: TestIdentity;
  span: Span;
  receiver: string;
  method: 'route' | 'routeFromHAR' | 'routeWebSocket';
  /** Source text of the URL argument. */
  url: string;
  /** Absolute origin named by the URL, when it names one. */
  origin: string | null;
  change: 'added' | 'changed' | 'unchanged';
  eligibility: MockEligibility;
  reason: string;
}

export type MockVerdict = 'confirmed_dependency' | 'no_dependency_observed' | 'unused' | 'inconclusive' | 'refused' | 'omitted';

export interface ObservedRequest {
  method: string;
  path: string;
  origin: string;
  status: number | null;
  /** Where the response came from: the local service, or blocked by the experiment. */
  provenance: 'local-service' | 'blocked' | 'failed';
  contentType: string | null;
  /** Why a request was blocked or failed (e.g. `redirect to http://127.0.0.1:9`). */
  note: string | null;
}

export interface MockExperiment {
  id: string;
  mock: MockRegistration;
  verdict: MockVerdict;
  baseline: VariantRun[];
  instrumented: VariantRun | null;
  replay: VariantRun[];
  /** Requests the intended registration fulfilled during the instrumented run. */
  fulfilled: Array<{ method: string; path: string }>;
  /** Requests that reached (or were blocked from) the real destination during each replay. */
  observed: ObservedRequest[][];
  failure: string | null;
  failureLine: number | null;
  explanation: string;
  edit: string;
  containment: string | null;
  approval: ApprovalState;
}

// ---------------------------------------------------------------- variants and approvals

export interface ManifestEntry {
  path: string;
  origin: Side;
  blob: string;
}

export interface VariantManifest {
  variant: Variant;
  digest: string;
  files: number;
  fromBase: number;
  fromHead: number;
  /** Path of the full manifest (every file, origin, hash), relative to runDir. */
  manifest: string;
  conflicts: Array<{ path: string; reason: string }>;
  incompatible: string | null;
  reusedFrom: Variant | null;
}

export interface CompareApproval {
  rule: string;
  project: string | null;
  file: string;
  test: string;
  change: string;
  reason: string;
}

export interface ApprovalReport {
  source: Side | 'none';
  applied: CompareApproval[];
  /** In head but not in the trusted base: shown for review, not applied by default. */
  new: CompareApproval[];
  /** Same rule, test and file as a finding, but for different code: the change was edited since approval. */
  invalidated: CompareApproval[];
  /** Match nothing in this comparison. */
  stale: CompareApproval[];
}

export type CheckState = 'ran' | 'disabled' | 'incomplete' | 'refused' | 'not-applicable';

export interface CheckReport {
  state: CheckState;
  reason: string;
}

export interface CompareCoverage {
  filesChanged: number;
  specFilesInScope: number;
  testsInScope: number;
  testsAdded: number;
  testsRemoved: number;
  testsEdited: number;
  testsRenamed: number;
  testsUnchanged: number;
  staticFindings: number;
  highPriority: number;
  testsVerified: number;
  testsOmitted: number;
  outcomesInconclusive: number;
  mocksFound: number;
  mocksSupported: number;
  mockExperiments: number;
  predictedRuns: number;
  runsExecuted: number;
  runsReused: number;
}

export interface CompareSummary {
  schemaVersion: typeof COMPARE_SCHEMA_VERSION;
  tool: { name: string; version: string };
  command: 'compare';
  runId: string;
  mode: 'static' | 'full';
  staticOnly: boolean;
  strict: boolean;
  complete: boolean;
  exitCode: ExitCode;
  status: 'clean' | 'blocking' | 'incomplete' | 'error';
  headline: string;
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  runDir: string;
  report: string | null;
  versions: { pwAudit: string; node: string; git: string | null; playwright: string | null; typescript: string; os: string };
  inputs: CompareInputs;
  checks: { static: CheckReport; original: CheckReport; mocks: CheckReport };
  limits: { runTimeoutMs: number; budgetMs: number; maxTests: number; maxCandidates: number; attemptsPerVariant: 2; workers: 1; retries: 0 };
  coverage: CompareCoverage;
  files: FileChange[];
  exclusions: Exclusion[];
  tests: TestPair[];
  identityIssues: IdentityIssue[];
  findings: StaticFinding[];
  outcomes: RuntimeOutcome[];
  mocks: MockRegistration[];
  mockExperiments: MockExperiment[];
  variants: VariantManifest[];
  omitted: Array<{ kind: 'test' | 'mock'; id: string; reason: string }>;
  approvals: ApprovalReport;
  errors: Array<{ code: string; message: string }>;
  notices: string[];
}
