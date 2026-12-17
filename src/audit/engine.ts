import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { instrument, noopPatch, replaceWithNoop, verifyInstrumentation, verifyNoopEdit } from '../analysis/rewrite.ts';
import { actionLines, idBases, scanFile } from '../analysis/scanner.ts';
import { AuditError, describeError, isAuditError } from '../errors.ts';
import { findConfig, locatePlaywright, type ListedTest } from '../runner/playwright.ts';
import type { Attempt, Candidate, Finding, ScanResult } from '../types.ts';
import { clean, slug } from '../util/text.ts';
import { findApproval, loadApprovals, staleApprovals } from './approvals.ts';
import { classify } from './classify.ts';
import { SummaryBuilder } from './summary.ts';
import { resolveTargets } from './targets.ts';
import { BudgetExhausted, TrialRunner } from './trials.ts';

export interface AuditOptions {
  projectRoot: string;
  targets: string[];
  project: string | null;
  grep: string | null;
  config: string | null;
  runTimeoutMs: number;
  budgetMs: number;
  maxCandidates: number;
  outputDir: string;
  passEnv: string[];
  signal: AbortSignal;
  progress: (message: string) => void;
}

export interface AuditResult {
  builder: SummaryBuilder;
  runDir: string;
  scans: ScanResult[];
  sources: Map<string, string>;
}

function makeRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

interface SelectedTest {
  listed: ListedTest;
  candidates: Candidate[];
}

export async function runAudit(options: AuditOptions): Promise<AuditResult> {
  const runId = makeRunId();
  const runDir = join(options.outputDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const builder = new SummaryBuilder(options, runId, runDir);
  const sources = new Map<string, string>();
  let scans: ScanResult[] = [];
  let runner: TrialRunner | null = null;
  try {
    const files = resolveTargets(options.projectRoot, options.targets);
    builder.selectionFiles(files);
    const bases = idBases(files);
    scans = files.map((file) => scanFile(options.projectRoot, file, bases.get(file)));
    for (const scan of scans) {
      sources.set(scan.file, readFileSync(join(options.projectRoot, scan.file), 'utf8'));
      if (scan.parseErrors.length > 0) throw new AuditError('parse-error', `${scan.file} has syntax errors: ${scan.parseErrors[0]}`);
    }
    builder.addScans(scans);
    const approvals = loadApprovals(options.projectRoot);
    const install = locatePlaywright(options.projectRoot);
    builder.playwrightVersion(install.version);
    const configRel = findConfig(options.projectRoot, options.config ?? undefined);
    options.progress(`pw-audit: ${scans.reduce((n, scan) => n + scan.candidates.length, 0)} candidate(s) in ${files.length} file(s); preparing an isolated copy…`);
    runner = new TrialRunner({
      projectRoot: options.projectRoot, configRel, install, runDir, runId, runTimeoutMs: options.runTimeoutMs,
      budgetMs: options.budgetMs, startedAt: builder.startedMs, passEnv: options.passEnv, outputDir: options.outputDir,
      signal: options.signal, progress: options.progress,
    });

    const selected = await selectTests(runner, files, scans, options, builder);
    builder.selectedTests(selected.map((entry) => entry.listed));
    const queue = limitCandidates(selected, options.maxCandidates, builder);
    const audited: Array<{ file: string; titlePath: string[] }> = [];

    for (const entry of queue) {
      if (entry.candidates.length === 0) continue;
      audited.push({ file: entry.listed.file, titlePath: entry.listed.titlePath });
      if (runner.budgetExhausted || options.signal.aborted) {
        entry.candidates.forEach((candidate) => builder.omit(candidate, options.signal.aborted ? 'The audit was cancelled before this candidate ran.' : 'The run budget was exhausted before this candidate ran.'));
        continue;
      }
      try {
        await auditTest(runner, entry, sources.get(entry.listed.file) ?? '', approvals, builder, options);
      } catch (error) {
        if (!(error instanceof BudgetExhausted) && !(isAuditError(error) && error.code === 'cancelled')) throw error;
        // Never let an unfinished candidate disappear: it is reported as omitted, so the audit is incomplete.
        const reason = error instanceof BudgetExhausted ? 'The run budget was exhausted before this candidate finished.' : 'The audit was cancelled before this candidate finished.';
        for (const candidate of entry.candidates) if (!builder.hasFinding(candidate)) builder.omit(candidate, reason);
        builder.notice(error instanceof BudgetExhausted ? 'The run budget was exhausted; remaining candidates were not evaluated.' : 'The audit was cancelled.');
      }
    }
    for (const stale of staleApprovals(approvals, audited, queue.flatMap((entry) => entry.candidates))) builder.staleApproval(stale);
  } catch (error) {
    if (isAuditError(error)) builder.error(error.code, error.message, error.exitCode);
    else builder.error('internal-error', describeError(error));
  } finally {
    if (runner) {
      builder.runsExecuted(runner.runsExecuted);
      runner.dispose();
    }
    if (options.signal.aborted) {
      builder.markInterrupted();
      builder.notice('The audit was interrupted; results are incomplete.');
    }
  }
  return { builder, runDir, scans, sources };
}

async function selectTests(runner: TrialRunner, files: string[], scans: ScanResult[], options: AuditOptions, builder: SummaryBuilder): Promise<SelectedTest[]> {
  const grep = options.grep ? options.grep.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') : null;
  const listed = await runner.list(files, options.project, grep);
  if (listed.timedOut) throw new AuditError('list-timeout', 'Listing tests exceeded the per-run timeout.');
  if (!listed.doc) throw new AuditError('list-failed', `Playwright could not list tests (exit ${listed.exitCode}). See ${listed.logFile}`);
  if (listed.doc.errors.some((error) => /No tests found/i.test(error.message))) {
    throw new AuditError('no-tests-selected', `Zero tests selected (files: ${files.join(', ')}${options.project ? `, project: ${options.project}` : ''}${options.grep ? `, grep: ${options.grep}` : ''}).`);
  }
  if (listed.doc.errors.length > 0) throw new AuditError('list-failed', `Playwright could not load the tests: ${clean(listed.doc.errors[0]?.message ?? '', 600)}`);
  const inFiles = listed.doc.listed.filter((test) => files.includes(test.file));
  const projects = [...new Set(inFiles.map((test) => test.project))];
  if (!options.project && projects.length > 1) {
    throw new AuditError('project-required', `These tests run in several projects (${projects.join(', ')}). Pass --project <name>.`);
  }
  if (inFiles.length === 0) {
    throw new AuditError('no-tests-selected', `Zero tests selected (files: ${files.join(', ')}${options.project ? `, project: ${options.project}` : ''}${options.grep ? `, grep: ${options.grep}` : ''}).`);
  }
  const selected: SelectedTest[] = [];
  const reported = new Set<string>();
  for (const test of inFiles) {
    const key = `${test.file}:${test.line}:${test.project}`;
    const scan = scans.find((entry) => entry.file === test.file);
    if (scan && !scan.tests.some((ref) => ref.line === test.line)) {
      // Playwright runs this test but the scanner never saw it: unanalyzed code must not count as clean.
      if (!scan.reviewItems.some((item) => item.kind === 'unrecognized-test' && item.testLine === test.line)) {
        scan.reviewItems.push({
          id: `${scan.file}:${test.line}:unrecognized`, file: test.file, kind: 'unrecognized-test', category: 'unsupported',
          location: { line: test.line, column: test.column, endLine: test.line, endColumn: test.column },
          snippet: test.title,
          reason: 'Playwright runs this test, but pw-audit could not find its declaration in the source (unrecognized test binding or generated test), so its patches were not analyzed.',
          test: test.title, testLine: test.line,
        });
      }
    }
    const candidates = scans.find((scan) => scan.file === test.file)?.candidates.filter((candidate) => candidate.test.line === test.line) ?? [];
    const shared = inFiles.filter((other) => `${other.file}:${other.line}:${other.project}` === key).length > 1;
    if (shared) {
      // Parameterized tests declared in a loop share one line; a file:line run cannot isolate one of them.
      if (!reported.has(key)) candidates.forEach((candidate) => builder.omit(candidate, 'Parameterized tests declared on one line cannot be isolated; not replayed.'));
      reported.add(key);
      selected.push({ listed: test, candidates: [] });
    } else {
      selected.push({ listed: test, candidates });
    }
  }
  return selected;
}

function limitCandidates(selected: SelectedTest[], max: number, builder: SummaryBuilder): SelectedTest[] {
  let budget = max;
  return selected.map((entry) => {
    const kept = entry.candidates.slice(0, Math.max(0, budget));
    for (const candidate of entry.candidates.slice(kept.length)) builder.omit(candidate, `Over --max-candidates ${max}.`);
    budget -= kept.length;
    return { listed: entry.listed, candidates: kept };
  });
}

async function auditTest(runner: TrialRunner, entry: SelectedTest, source: string, approvals: ReturnType<typeof loadApprovals>, builder: SummaryBuilder, options: AuditOptions): Promise<void> {
  const { listed, candidates } = entry;
  const expected = { file: listed.file, line: listed.line, project: listed.project };
  const label = `test-${slug(listed.file)}-L${listed.line}`;
  options.progress(`▶ ${listed.file}:${listed.line} "${listed.title}" — ${candidates.length} candidate(s)`);

  const baseline: Attempt[] = [];
  for (const attempt of [1, 2]) {
    const result = await runner.trial(label, 'baseline', attempt, expected, null, null);
    baseline.push(result);
    // Every later run would fail the same way: stop with a stable, actionable error.
    for (const code of ['browser-missing', 'browser-launch-failed']) {
      if (result.infraError?.startsWith(`${code}:`)) throw new AuditError(code, result.infraError.slice(code.length + 1).trim());
    }
  }
  let instrumented: Attempt | null = null;
  let instrumentationProblems: string[] = [];
  if (baseline.every((attempt) => attempt.status === 'passed') && listed.expectedStatus === 'passed') {
    const marked = instrument(source, candidates);
    const check = verifyInstrumentation(listed.file, source, marked, candidates);
    // A bad edit makes these candidates inconclusive; it never aborts the whole audit.
    if (check.ok) instrumented = await runner.trial(label, 'instrumented', 1, expected, (copy) => writeFileSync(join(copy, listed.file), marked), null);
    else instrumentationProblems = check.problems;
  }
  const lines = actionLines(listed.file, source, listed.line);
  for (const candidate of candidates) {
    const baselineReady = baseline.every((attempt) => attempt.status === 'passed') && instrumented?.status === 'passed' &&
      instrumented.executedCandidates.includes(candidate.id);
    const rewritten = replaceWithNoop(source, candidate);
    const edit = verifyNoopEdit(listed.file, source, rewritten, candidate);
    const replay: Attempt[] = [];
    if (baselineReady && edit.ok) {
      options.progress(`  replaying without ${candidate.id} (${candidate.file}:${candidate.location.line})`);
      try {
        for (const attempt of [1, 2]) {
          replay.push(await runner.trial(candidate.id, 'replay', attempt, expected, (copy) => writeFileSync(join(copy, listed.file), rewritten), candidate.id));
        }
      } catch (error) {
        if (error instanceof BudgetExhausted || (isAuditError(error) && error.code === 'cancelled')) {
          builder.omit(candidate, error instanceof BudgetExhausted ? 'The run budget ran out during this replay.' : 'Cancelled during this replay.');
        }
        throw error;
      }
    }
    const verdict = classify({ candidate, expectedStatus: listed.expectedStatus, baseline, instrumented, replay, editProblems: edit.problems, instrumentationProblems, actionLines: lines });
    const approval = findApproval(approvals, candidate);
    const finding: Finding = {
      id: candidate.id,
      test: listed.title,
      titlePath: listed.titlePath,
      project: listed.project,
      file: candidate.file,
      line: candidate.location.line,
      column: candidate.location.column,
      endLine: candidate.location.endLine,
      testLine: listed.line,
      kind: candidate.kind,
      statement: candidate.snippet,
      fingerprint: candidate.fingerprint,
      baseline: baseline.map((attempt) => attempt.status),
      replay: replay.map((attempt) => attempt.status),
      failure: verdict.failure,
      failureLine: verdict.failureLine,
      verdict: verdict.verdict,
      reason: verdict.reason,
      approved: approval !== null,
      approval: approval ? { reason: approval.reason } : null,
      evidence: [],
      patch: noopPatch(candidate.file, source, candidate),
      attempts: [...baseline, ...(instrumented ? [instrumented] : []), ...replay],
    };
    finding.evidence = [baseline[0]?.evidence.video, replay[0]?.evidence.video, replay[0]?.evidence.screenshot, baseline[0]?.evidence.trace, replay[0]?.evidence.trace]
      .filter((path): path is string => typeof path === 'string');
    builder.addFinding(finding);
    options.progress(`  ${finding.verdict}${finding.approved ? ' (approved)' : ''}: ${finding.reason}`);
  }
}
