import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { dirname, relative } from 'node:path';
import ts from 'typescript';
import type { ListedTest } from '../runner/playwright.ts';
import {
  EXIT, SCHEMA_VERSION, type Approval, type AuditErrorRecord, type AuditSummary, type Candidate, type ExitCode,
  type Finding, type OmittedCandidate, type ReviewItem, type ScanResult,
} from '../types.ts';
import { bound, clean, redact, toPosix } from '../util/text.ts';
import { TOOL_NAME, TOOL_VERSION } from '../version.ts';

const MAX_ITEMS = 100;
const NOTICES = [
  'Evidence (videos, traces, logs) stays on this machine under runDir. pw-audit uploads nothing.',
  'Anything an AI agent reads from this summary or the evidence can enter that agent provider\'s session.',
  'The disposable copy is not a security sandbox: tests run with your privileges. Audit trusted code only.',
];

interface BuilderOptions {
  projectRoot: string;
  project: string | null;
  grep: string | null;
  runTimeoutMs: number;
  budgetMs: number;
  maxCandidates: number;
}

const VERDICT_ORDER: Record<Finding['verdict'], number> = {
  confirmed_dependency: 0,
  inconclusive: 1,
  not_evaluated: 2,
  no_dependency_observed: 3,
};

/** Most severe first; ties keep file and line order so output stays stable. */
function bySeverity(a: Finding, b: Finding): number {
  return VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || Number(a.approved) - Number(b.approved) || a.file.localeCompare(b.file) || a.line - b.line;
}

export class SummaryBuilder {
  readonly startedMs = Date.now();
  private readonly startedAt = new Date().toISOString();
  private readonly options: BuilderOptions;
  private readonly runId: string;
  private readonly runDir: string;
  private files: string[] = [];
  private scans: ScanResult[] = [];
  private tests: ListedTest[] = [];
  private findings: Finding[] = [];
  private omitted: OmittedCandidate[] = [];
  private errors: Array<AuditErrorRecord & { exitCode: ExitCode }> = [];
  private stale: Approval[] = [];
  private notices: string[] = [];
  private runs = 0;
  private interrupted = false;
  private playwright: string | null = null;

  constructor(options: BuilderOptions, runId: string, runDir: string) {
    this.options = options;
    this.runId = runId;
    this.runDir = runDir;
  }

  selectionFiles(files: string[]): void { this.files = files; }
  addScans(scans: ScanResult[]): void { this.scans = scans; }
  playwrightVersion(version: string): void { this.playwright = version; }
  selectedTests(tests: ListedTest[]): void { this.tests = tests; }
  runsExecuted(count: number): void { this.runs = count; }
  addFinding(finding: Finding): void { this.findings.push(finding); }
  hasFinding(candidate: Pick<Candidate, 'id' | 'file'>): boolean { return this.findings.some((finding) => finding.id === candidate.id && finding.file === candidate.file); }
  markInterrupted(): void { this.interrupted = true; }
  staleApproval(approval: Approval): void { this.stale.push(approval); }
  notice(text: string): void { if (!this.notices.includes(text)) this.notices.push(text); }
  error(code: string, message: string, exitCode: ExitCode = EXIT.error): void {
    this.errors.push({ code, message: clean(message, 800), exitCode });
  }
  omit(candidate: Candidate, reason: string): void {
    if (this.omitted.some((entry) => entry.candidateId === candidate.id && entry.file === candidate.file)) return;
    this.omitted.push({ candidateId: candidate.id, file: candidate.file, line: candidate.location.line, test: candidate.test.title, reason });
  }

  /** Review items of the selected tests, matched by file and declaration line (titles can be templates). */
  private selectedReviewItems(): ReviewItem[] {
    const selectedTests = new Set(this.tests.map((test) => `${test.file}:${test.line}`));
    const selectedFiles = new Set(this.tests.map((test) => test.file));
    return this.scans.flatMap((scan) => scan.reviewItems).filter((item) =>
      this.tests.length === 0 || (selectedFiles.has(item.file) && (item.testLine === null || selectedTests.has(`${item.file}:${item.testLine}`))));
  }

  private missingEvidence(): string[] {
    const problems: string[] = [];
    for (const finding of this.findings) {
      if (finding.verdict !== 'confirmed_dependency' && finding.verdict !== 'no_dependency_observed') continue;
      const baseline = finding.attempts.find((attempt) => attempt.phase === 'baseline');
      const replay = finding.attempts.find((attempt) => attempt.phase === 'replay');
      if (!baseline?.evidence.video) problems.push(`${finding.id}: baseline video missing`);
      if (!replay?.evidence.video) problems.push(`${finding.id}: replay video missing`);
    }
    return problems;
  }

  build(report: string | null): AuditSummary {
    const reviewItems = this.selectedReviewItems();
    const unsupported = reviewItems.filter((item) => item.category === 'unsupported');
    const missing = this.missingEvidence();
    for (const problem of missing) this.notice(`Evidence missing (${problem}); the audit is marked incomplete.`);
    for (const approval of this.stale) this.notice(`Approval for ${approval.file} › ${approval.test} no longer matches the code (fingerprint ${approval.fingerprint}); it was not applied.`);
    const count = (verdict: Finding['verdict']) => this.findings.filter((finding) => finding.verdict === verdict).length;
    const confirmed = this.findings.filter((finding) => finding.verdict === 'confirmed_dependency');
    const unapproved = confirmed.filter((finding) => !finding.approved);
    const inconclusive = count('inconclusive') + count('not_evaluated');
    const hasFatal = this.errors.some((error) => error.exitCode === EXIT.error);
    const incomplete = this.interrupted || this.errors.length > 0 || inconclusive > 0 || this.omitted.length > 0 || unsupported.length > 0 || missing.length > 0;
    const exitCode: ExitCode = hasFatal ? EXIT.error : unapproved.length > 0 ? EXIT.confirmed : incomplete ? EXIT.incomplete : EXIT.clean;
    const status: AuditSummary['status'] = exitCode === EXIT.error ? 'error' : exitCode === EXIT.confirmed ? 'confirmed_dependency' : exitCode === EXIT.incomplete ? 'incomplete' : 'clean';
    const candidatesFound = this.findings.length + this.omitted.filter((entry) => !this.findings.some((finding) => finding.id === entry.candidateId)).length;
    const finished = Date.now();

    const headline = (() => {
      if (exitCode === EXIT.error) return `Error: ${this.errors.find((error) => error.exitCode === EXIT.error)?.message ?? 'audit failed'}`;
      if (exitCode === EXIT.confirmed) {
        const where = unapproved.slice(0, 3).map((finding) => `${finding.file}:${finding.line}`).join(', ');
        return `${unapproved.length} passing test${unapproved.length === 1 ? '' : 's'} depend${unapproved.length === 1 ? 's' : ''} on a browser-side patch (${where}).`;
      }
      if (exitCode === EXIT.incomplete) {
        const parts = [
          inconclusive ? `${inconclusive} inconclusive` : '',
          this.omitted.length ? `${this.omitted.length} omitted` : '',
          unsupported.length ? `${unsupported.length} unsupported construct${unsupported.length === 1 ? '' : 's'}` : '',
          missing.length ? 'evidence missing' : '',
          this.interrupted ? 'interrupted' : '',
          this.errors.length ? this.errors[0]!.message : '',
        ].filter(Boolean);
        return `Incomplete, not clean: ${parts.join(', ')}.`;
      }
      if (this.findings.length === 0) return `No patch candidates in ${this.tests.length} selected test${this.tests.length === 1 ? '' : 's'}${reviewItems.length ? `; ${reviewItems.length} item(s) listed for review` : ''}.`;
      return `No unapproved dependency: ${count('no_dependency_observed')} candidate(s) with no dependency observed${confirmed.length ? `, ${confirmed.length} approved dependency` : ''}.`;
    })();

    return {
      schemaVersion: SCHEMA_VERSION,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      command: 'audit',
      runId: this.runId,
      complete: !incomplete && !hasFatal,
      exitCode,
      status,
      headline: clean(headline, 400),
      startedAt: this.startedAt,
      finishedAt: new Date(finished).toISOString(),
      elapsedMs: finished - this.startedMs,
      runDir: toPosix(relative(this.options.projectRoot, this.runDir)) || '.',
      report,
      versions: {
        pwAudit: TOOL_VERSION,
        node: process.version,
        playwright: this.playwright,
        typescript: ts.version,
        os: `${platform()} ${release()} ${arch()}`,
      },
      selection: {
        files: this.files,
        project: this.options.project ?? (this.tests[0]?.project || null),
        grep: this.options.grep,
        tests: this.tests.slice(0, MAX_ITEMS).map((test) => ({ title: clean(test.title, 200), file: test.file, line: test.line })),
      },
      settings: {
        runTimeoutMs: this.options.runTimeoutMs,
        budgetMs: this.options.budgetMs,
        maxCandidates: this.options.maxCandidates,
        workers: 1,
        retries: 0,
        attemptsPerPhase: 2,
      },
      coverage: {
        filesScanned: this.scans.length,
        testsSelected: this.tests.length,
        testsWithCandidates: new Set([...this.findings.map((f) => `${f.file}:${f.titlePath.join('>')}`), ...this.omitted.map((o) => `${o.file}:${o.test}`)]).size,
        candidatesFound,
        candidatesEvaluated: this.findings.filter((finding) => finding.verdict !== 'not_evaluated').length,
        candidatesOmitted: this.omitted.length,
        confirmed: confirmed.length,
        approved: confirmed.filter((finding) => finding.approved).length,
        noDependency: count('no_dependency_observed'),
        inconclusive,
        reviewItems: reviewItems.length,
        unsupportedItems: unsupported.length,
        ignoredReadOnly: this.scans.reduce((total, scan) => total + scan.ignored.length, 0),
        runsExecuted: this.runs,
      },
      findings: [...this.findings].sort(bySeverity).slice(0, MAX_ITEMS).map(boundFinding),
      reviewItems: reviewItems.slice(0, MAX_ITEMS).map((item) => ({ ...item, snippet: clean(item.snippet, 400), reason: clean(item.reason, 400) })),
      omitted: this.omitted.slice(0, MAX_ITEMS),
      staleApprovals: this.stale.map((approval) => ({ ...approval, reason: clean(approval.reason, 300) })),
      errors: this.errors.map(({ code, message }) => ({ code, message })),
      notices: [...NOTICES, ...this.notices].map((notice) => bound(notice, 400)),
    };
  }
}

function boundFinding(finding: Finding): Finding {
  return {
    ...finding,
    test: clean(finding.test, 200),
    titlePath: finding.titlePath.map((title) => clean(title, 200)),
    statement: redact(bound(finding.statement, 600)),
    failure: finding.failure === null ? null : clean(finding.failure, 400),
    reason: clean(finding.reason, 600),
    patch: redact(bound(finding.patch, 2000)),
    approval: finding.approval ? { reason: clean(finding.approval.reason, 300) } : null,
    attempts: finding.attempts.map((attempt) => ({
      ...attempt,
      failure: attempt.failure ? { ...attempt.failure, message: clean(attempt.failure.message, 800) } : null,
      infraError: attempt.infraError === null ? null : clean(attempt.infraError, 600),
      timeline: attempt.timeline.slice(0, 60),
    })),
  };
}

/** Write a file atomically: temp file in the same directory, then rename. */
export function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
