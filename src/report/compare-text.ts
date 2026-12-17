import { posix } from 'node:path';
import type { CompareSummary, MockExperiment, RuntimeOutcome, StaticFinding, VariantResult } from '../compare/types.ts';

const EXIT_LABEL: Record<number, string> = {
  0: 'clean',
  1: 'blocking result',
  2: 'configuration or execution error',
  3: 'incomplete or inconclusive',
};

const VERDICT_LABEL: Record<RuntimeOutcome['verdict'], string> = {
  'regression-hidden': '✖ ORIGINAL CHECK FAILS ON HEAD',
  'persistent-failure': '✖ EXISTING FAILURE PERSISTS',
  'removed-and-original-fails': '✖ REMOVED, ORIGINAL FAILS ON HEAD',
  'head-test-fails': '✖ HEAD TEST FAILS',
  'original-check-now-passes': '✔ ORIGINAL CHECK NOW PASSES',
  'original-check-still-passes': '✔ ORIGINAL CHECK STILL PASSES',
  'removed-original-still-passes': '✔ REMOVED, ORIGINAL STILL PASSES',
  'new-test-passes': '✔ NEW TEST PASSES',
  'other-stable': '· STABLE (SEE DETAILS)',
  inconclusive: '? INCONCLUSIVE',
};

const MOCK_LABEL: Record<MockExperiment['verdict'], string> = {
  confirmed_dependency: '✖ CONFIRMED MOCK DEPENDENCY',
  no_dependency_observed: '✔ NO DEPENDENCY OBSERVED',
  unused: '· MOCK UNUSED',
  inconclusive: '? INCONCLUSIVE',
  refused: '! REFUSED',
  omitted: '· OMITTED',
};

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : '?');
const one = (text: string, max = 160) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function variant(result: VariantResult): string {
  const state = result.state === 'pass' ? 'pass' : result.state === 'fail' ? `fail${result.failureLine ? ` @${result.failureLine}` : ''}` : result.state;
  return `${result.variant} ${state}`;
}

function findingLines(finding: StaticFinding): string[] {
  const where = finding.after ?? finding.before;
  const approval = finding.approval.status === 'approved' ? `  [approved: ${one(finding.approval.reason ?? '', 80)}]` : '';
  const out = [`  ${finding.priority.toUpperCase().padEnd(6)}  ${finding.id}  ${where ? `${where.file}:${where.line}` : '(project)'}  ${finding.rule}${approval}`];
  if (finding.tests.length === 1) out.push(`          test    ${finding.tests[0]!.titlePath.join(' › ')}`);
  else if (finding.tests.length > 1) out.push(`          tests   ${finding.affectedTests} affected (${finding.tests.slice(0, 3).map((test) => test.titlePath.at(-1)).join(', ')}${finding.tests.length > 3 ? ', …' : ''})`);
  if (finding.before) out.push(`          before  ${one(finding.before.snippet)}`);
  if (finding.after) out.push(`          after   ${one(finding.after.snippet)}`);
  out.push(`          why     ${one(finding.explanation, 400)}`);
  if (finding.excludedTests.length > 0) out.push(`          excludes ${finding.excludedTests.length} test(s) from the run`);
  return out;
}

/** Plain-text compare summary for terminals and terminal agents. */
export function renderCompareText(summary: CompareSummary): string {
  const at = (path: string) => posix.join(summary.runDir, path);
  const inputs = summary.inputs;
  const out: string[] = [];
  out.push(`pw-audit ${summary.tool.version} compare · exit ${summary.exitCode} (${EXIT_LABEL[summary.exitCode]})`);
  if (summary.staticOnly) out.push('STATIC REVIEW ONLY: no test was run and the application was not verified.');
  out.push(summary.headline);
  const head = inputs.head.kind === 'worktree' ? `working tree on ${short(inputs.head.commit)} (digest ${short(inputs.worktreeDigest)})` : `${inputs.head.ref} ${short(inputs.head.commit)}`;
  const base = `${inputs.base.ref} ${short(inputs.base.commit)}${inputs.effectiveBase.mergeBase ? ` → merge base ${short(inputs.effectiveBase.commit)}` : ''}`;
  out.push(`base    ${base}`);
  out.push(`head    ${head}`);
  out.push(`checks  static: ${summary.checks.static.state} · original tests (A/B/C): ${summary.checks.original.state} · mock replay: ${summary.checks.mocks.state}`);
  const c = summary.coverage;
  out.push(`tests   ${c.testsInScope} in scope: ${c.testsEdited} edited · ${c.testsRenamed} renamed · ${c.testsAdded} added · ${c.testsRemoved} removed · ${c.testsUnchanged} unchanged`);

  const findings = summary.findings.filter((finding) => finding.priority !== 'info');
  if (findings.length > 0) {
    out.push('');
    out.push('Static findings (what the change does to the tests; not runtime results, not accusations):');
    for (const finding of findings.slice(0, 20)) out.push(...findingLines(finding));
    if (findings.length > 20) out.push(`  … ${findings.length - 20} more in the JSON summary`);
  }
  const info = summary.findings.length - findings.length;
  if (info > 0) out.push(`  (${info} informational item(s) in the JSON summary)`);

  if (summary.outcomes.length > 0) {
    out.push('');
    out.push('Runtime outcomes (A = base app + base tests · B = head app + head tests · C = head app + base tests; 2 runs each):');
    for (const outcome of summary.outcomes) {
      const identity = outcome.head ?? outcome.base!;
      const approved = outcome.approval.status === 'approved' ? `  [approved: ${one(outcome.approval.reason ?? '', 80)}]` : '';
      out.push(`  ${VERDICT_LABEL[outcome.verdict]}  ${identity.file}:${identity.line}  ${identity.titlePath.join(' › ')}${approved}`);
      out.push(`      ${variant(outcome.A)} · ${variant(outcome.B)} · ${variant(outcome.C)}`);
      out.push(`      ${one(outcome.explanation, 400)}`);
    }
  }
  if (summary.mockExperiments.length > 0) {
    out.push('');
    out.push('Mock replay (the registration disabled; requests went to the allowed local service):');
    for (const experiment of summary.mockExperiments) {
      const approved = experiment.approval.status === 'approved' ? `  [approved: ${one(experiment.approval.reason ?? '', 80)}]` : '';
      out.push(`  ${MOCK_LABEL[experiment.verdict]}  ${experiment.mock.span.file}:${experiment.mock.span.line}  ${experiment.mock.url}${approved}`);
      out.push(`      ${one(experiment.explanation, 400)}`);
    }
  }
  const unsupported = summary.mocks.filter((mock) => mock.eligibility === 'unsupported' && mock.change !== 'unchanged');
  if (unsupported.length > 0) {
    out.push('');
    out.push('Mocks listed for review (not replayed):');
    for (const mock of unsupported.slice(0, 10)) out.push(`  • ${mock.span.file}:${mock.span.line}  ${mock.url}: ${one(mock.reason, 200)}`);
  }
  if (summary.identityIssues.length > 0) {
    out.push('');
    out.push('Test identity issues:');
    for (const issue of summary.identityIssues.slice(0, 10)) out.push(`  ${issue.blocksReplay ? '!' : '•'} ${issue.kind}  ${issue.file}:${issue.line}  ${one(issue.reason, 200)}`);
  }
  const a = summary.approvals;
  if (a.applied.length + a.new.length + a.invalidated.length + a.stale.length > 0) {
    out.push('');
    out.push(`approvals (${a.source}): ${a.applied.length} applied · ${a.new.length} new in head (not applied) · ${a.invalidated.length} invalidated by later edits · ${a.stale.length} stale`);
  }
  if (summary.omitted.length > 0) {
    out.push('');
    out.push('Omitted (not evaluated):');
    for (const entry of summary.omitted.slice(0, 10)) out.push(`  ${entry.kind} ${entry.id}: ${entry.reason}`);
  }
  if (!summary.complete && summary.errors.length === 0) out.push('', 'INCOMPLETE: some requested work did not finish (see checks, outcomes and omitted).');
  for (const error of summary.errors) out.push(`error [${error.code}] ${error.message}`);
  out.push('');
  out.push(`coverage  ${c.filesChanged} changed file(s) · ${c.staticFindings} finding(s) (${c.highPriority} high) · ${c.testsVerified} verified · ${c.runsExecuted}/${c.predictedRuns} Playwright runs (${c.runsReused} reused) · ${(summary.elapsedMs / 1000).toFixed(1)}s`);
  if (summary.report) out.push(`report    ${at(summary.report)}`);
  out.push(`summary   ${at('summary.json')}`);
  return `${out.join('\n')}\n`;
}
