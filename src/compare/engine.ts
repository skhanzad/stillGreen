import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { AuditError, describeError, isAuditError } from '../errors.ts';
import { applyApprovals, loadCompareApprovals, mockApprovable, outcomeApprovable, staticApprovable, type ApprovalSet } from './approvals.ts';
import { buildInventory, normalizeScope, type Inventory } from './inventory.ts';
import { loadRevisions, type LoadedRevisions } from './revisions.ts';
import { analyzeStatic, type StaticResult } from './static.ts';
import { CompareSummaryBuilder } from './summary.ts';
import type { Side } from './types.ts';

export interface CompareOptions {
  projectRoot: string;
  targets: string[];
  base: string;
  head: string | null;
  mergeBase: boolean;
  staticOnly: boolean;
  strict: boolean;
  project: string | null;
  grep: string | null;
  config: string | null;
  testSupport: string[];
  approvalsFrom: Side;
  replayMocks: boolean;
  /** Validated loopback origins, plus 'self' for the runner's own port. */
  mockOrigins: string[];
  runTimeoutMs: number;
  budgetMs: number;
  maxTests: number;
  maxCandidates: number;
  outputDir: string;
  passEnv: string[];
  signal: AbortSignal;
  progress: (message: string) => void;
}

/** Everything the runtime stage needs from the static stage. */
export interface CompareContext {
  options: CompareOptions;
  builder: CompareSummaryBuilder;
  runId: string;
  runDir: string;
  revisions: LoadedRevisions;
  inventory: Inventory;
  analysis: StaticResult;
}

export interface CompareResult {
  builder: CompareSummaryBuilder;
  runDir: string;
  analysis: StaticResult | null;
}

export type RuntimeStage = (context: CompareContext) => Promise<void>;

function makeRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-compare-${randomBytes(3).toString('hex')}`;
}

/** Keep only tests whose title path contains `grep` (literal, like audit's --grep). */
function filterByGrep(analysis: StaticResult, grep: string): StaticResult {
  const matches = (titlePath: string[] | undefined) => Boolean(titlePath && titlePath.join(' ').includes(grep));
  const matched = analysis.matched.filter((item) => matches(item.base?.titlePath) || matches(item.head?.titlePath));
  const keep = new Set(matched.map((item) => item.pair.id));
  return {
    ...analysis,
    matched,
    pairs: analysis.pairs.filter((pair) => keep.has(pair.id)),
    findings: analysis.findings.filter((finding) => finding.tests.length === 0 || finding.tests.some((test) => matches(test.titlePath))),
    mocks: analysis.mocks.filter((mock) => matches(mock.test.titlePath)),
  };
}

export async function runCompare(options: CompareOptions, runtime: RuntimeStage | null): Promise<CompareResult> {
  const runId = makeRunId();
  const runDir = join(options.outputDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const builder = new CompareSummaryBuilder({
    projectRoot: options.projectRoot, mode: options.staticOnly ? 'static' : 'full', strict: options.strict, base: options.base, head: options.head, mergeBase: options.mergeBase,
    scope: options.targets, project: options.project, grep: options.grep, config: options.config, runTimeoutMs: options.runTimeoutMs,
    budgetMs: options.budgetMs, maxTests: options.maxTests, maxCandidates: options.maxCandidates,
  }, runId, runDir);
  let revisions: LoadedRevisions | null = null;
  let analysis: StaticResult | null = null;
  try {
    const scope = normalizeScope(options.targets, 'compare');
    const configRel = options.config ? normalizeScope([options.config], '--config')[0]! : null;
    const testSupport = options.testSupport.length > 0 ? normalizeScope(options.testSupport, '--test-support') : [];
    options.progress(`pw-audit compare: resolving ${options.base}${options.head ? `..${options.head}` : ' against the working tree'}${options.mergeBase ? ' (merge base)' : ''}…`);
    revisions = loadRevisions({ cwd: options.projectRoot, base: options.base, head: options.head, mergeBase: options.mergeBase });
    builder.inputs = {
      projectDir: revisions.ctx.prefix,
      base: revisions.base.resolved,
      head: revisions.head.resolved,
      effectiveBase: revisions.effectiveBase,
      worktreeDigest: revisions.worktreeDigest,
      scope,
      project: options.project,
      grep: options.grep,
      config: configRel,
      testRoots: [],
    };
    // Invalid approvals are a configuration error: fail before any work.
    const approvals: ApprovalSet = loadCompareApprovals(revisions.base, revisions.head, options.approvalsFrom);
    const inventory = buildInventory(revisions.ctx, revisions.base, revisions.head, { scope, testSupport, configRel }, revisions.exclusions);
    builder.inputs.testRoots = inventory.testRoots;
    builder.files = inventory.files;
    builder.exclusions = inventory.exclusions;
    if (inventory.specs.length === 0) {
      throw new AuditError('no-tests', `No Playwright spec files (*.spec.* / *.test.*) under ${scope.map((entry) => entry || '.').join(', ')} in the base or the head.`);
    }
    options.progress(`pw-audit compare: ${inventory.files.filter((file) => file.status !== 'unchanged').length} changed file(s), ${inventory.specs.length} spec file(s) in scope; reading tests…`);
    analysis = analyzeStatic(revisions.base, revisions.head, inventory, options.project);
    if (options.grep) analysis = filterByGrep(analysis, options.grep);
    builder.tests = analysis.pairs;
    builder.identityIssues = analysis.issues;
    builder.findings = analysis.findings;
    builder.mocks = analysis.mocks;
    for (const notice of analysis.notices) builder.notice(notice);
    const parseIssues = analysis.issues.filter((issue) => issue.kind === 'parse-error');
    builder.checks.static = parseIssues.length > 0
      ? { state: 'incomplete', reason: `${parseIssues.length} file(s) could not be parsed (${parseIssues[0]!.file}); their tests were not compared.` }
      : { state: 'ran', reason: `Compared ${analysis.pairs.length} test(s) in ${inventory.specs.length} spec file(s).` };
    if (!options.staticOnly) {
      if (!runtime) throw new AuditError('internal-error', 'The runtime stage is not available.');
      await runtime({ options, builder, runId, runDir, revisions, inventory, analysis });
    }
    builder.approvals = applyApprovals(approvals, [
      ...builder.findings.map((finding) => staticApprovable(finding, options.project)),
      ...builder.outcomes.map(outcomeApprovable),
      ...builder.mockExperiments.map(mockApprovable),
    ]);
    for (const approval of builder.approvals.new) {
      builder.notice(`Approval for ${approval.rule} on ${approval.file} exists only in the head version; it is listed, not applied (trusted approvals come from the base; use --approvals head to apply it).`);
    }
  } catch (error) {
    if (isAuditError(error)) builder.error(error.code, error.message, error.exitCode);
    else builder.error('internal-error', describeError(error));
  } finally {
    revisions?.dispose();
    if (options.signal.aborted) {
      builder.markInterrupted();
      builder.notice('The comparison was interrupted; results are incomplete.');
    }
  }
  return { builder, runDir, analysis };
}
