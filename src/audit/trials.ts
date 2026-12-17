import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditError } from '../errors.ts';
import { claimWorkspace, onExitSync, sweepStaleWorkspaces } from '../runner/cleanup.ts';
import { buildChildEnv } from '../runner/env.ts';
import { fileFilter, freePort, runPlaywright, type PlaywrightInstall, type ReportedResult, type ReporterDoc } from '../runner/playwright.ts';
import type { Attempt, Phase } from '../types.ts';
import { cloneSnapshot, materialize, planCopy, removeTree, type CopyPlan } from '../workspace/copy.ts';
import { interpretRun, type ExpectedTest } from './attempt.ts';

export class BudgetExhausted extends Error {
  constructor() {
    super('The overall run budget is exhausted.');
    this.name = 'BudgetExhausted';
  }
}

export interface TrialSettings {
  projectRoot: string;
  configRel: string;
  install: PlaywrightInstall;
  runDir: string;
  runId: string;
  runTimeoutMs: number;
  budgetMs: number;
  startedAt: number;
  passEnv: string[];
  outputDir: string;
  signal: AbortSignal;
  progress: (message: string) => void;
  /**
   * Writes the pristine snapshot. Default: a copy of the working tree at projectRoot. Compare
   * passes one that writes a variant (A, B or C) from Git blobs instead.
   */
  materializer?: (destination: string) => void;
  /** Launcher every Playwright run executes under (network containment for mock replay). */
  commandPrefix?: string[];
  /** Extra Playwright `use` options for every run. */
  useOverrides?: Record<string, string | boolean | number>;
}

/**
 * Owns the temporary workspace: one pristine snapshot of the working tree, cloned fresh for every
 * Playwright run (each run also gets its own port, so its own disposable web server).
 */
export class TrialRunner {
  readonly settings: TrialSettings;
  readonly plan: CopyPlan | null;
  runsExecuted = 0;
  budgetExhausted = false;
  private readonly tempRoot: string;
  private readonly snapshot: string;
  private readonly forgetExitHook: () => void;
  private counter = 0;

  constructor(settings: TrialSettings) {
    this.settings = settings;
    this.plan = settings.materializer ? null : planCopy(settings.projectRoot, [settings.outputDir]);
    sweepStaleWorkspaces();
    this.tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pw-audit-')));
    claimWorkspace(this.tempRoot);
    // Even a hard exit (second Ctrl-C) removes the temporary copies.
    this.forgetExitHook = onExitSync(() => removeTree(this.tempRoot));
    this.snapshot = join(this.tempRoot, 'snapshot');
    if (settings.materializer) settings.materializer(this.snapshot);
    else materialize(this.plan!, this.snapshot);
  }

  snapshotPath(rel: string): string {
    return join(this.snapshot, rel);
  }

  remainingMs(): number {
    return this.settings.budgetMs - (Date.now() - this.settings.startedAt);
  }

  private async execute(label: string, args: string[], prepare: ((copyRoot: string) => void) | null, phase: Phase | 'list', attempt: number) {
    const timeoutMs = Math.min(this.settings.runTimeoutMs, this.remainingMs());
    if (timeoutMs < 2000) {
      this.budgetExhausted = true;
      throw new BudgetExhausted();
    }
    if (this.settings.signal.aborted) throw new AuditError('cancelled', 'The audit was cancelled.', 3);
    const evidenceDir = join(this.settings.runDir, label);
    mkdirSync(evidenceDir, { recursive: true });
    const copyRoot = join(this.tempRoot, `trial-${++this.counter}`);
    cloneSnapshot(this.snapshot, copyRoot);
    prepare?.(copyRoot);
    const port = await freePort();
    // Tests learn only that they run under pw-audit and which port to use, never the phase:
    // the baseline and the replay must look identical to the code under test.
    const { env } = buildChildEnv(process.env, {
      PW_AUDIT: '1',
      PW_AUDIT_PORT: String(port),
      PW_AUDIT_RUN_ID: this.settings.runId,
      PW_AUDIT_PARENT_PID: String(process.pid),
    }, this.settings.passEnv);
    const logFile = join(evidenceDir, 'playwright.log');
    try {
      const run = await runPlaywright({
        install: this.settings.install,
        copyRoot,
        configRel: this.settings.configRel,
        args,
        reportFile: join(evidenceDir, 'reporter.json'),
        outputDir: join(evidenceDir, 'test-results'),
        logFile,
        env,
        timeoutMs,
        signal: this.settings.signal,
        ...(this.settings.commandPrefix ? { prefix: this.settings.commandPrefix } : {}),
        ...(this.settings.useOverrides ? { useOverrides: this.settings.useOverrides } : {}),
      });
      this.runsExecuted += 1;
      if (run.outcome.timedOut && this.remainingMs() < 2000) this.budgetExhausted = true;
      return { run, evidenceDir, logFile };
    } finally {
      removeTree(copyRoot);
    }
  }

  /** `playwright test --list` for the selected files, project and title filter. */
  async list(filters: string[], project: string | null, grep: string | null, label = 'list'): Promise<{ doc: ReporterDoc | null; logFile: string; exitCode: number | null; timedOut: boolean }> {
    const args = ['--list', ...filters.map((file) => fileFilter(file))];
    if (project) args.push('--project', project);
    if (grep) args.push('--grep', grep);
    const { run, logFile } = await this.execute(label, args, null, 'list', 1);
    return { doc: run.doc, logFile, exitCode: run.outcome.exitCode, timedOut: run.outcome.timedOut };
  }

  /**
   * Run exactly one test (file:line + project) in a fresh copy under `dir` (relative to runDir),
   * and return both the interpreted attempt and the raw reporter result (status, expected status, stdout).
   */
  async runOne(dir: string, expected: ExpectedTest, prepare: ((copyRoot: string) => void) | null, message: string, phase: Phase = 'baseline', noopCandidate: string | null = null): Promise<{ attempt: Attempt; result: ReportedResult | null }> {
    this.settings.progress(message);
    const { run, evidenceDir, logFile } = await this.execute(dir, [fileFilter(expected.file, expected.line), '--project', expected.project], prepare, phase, 1);
    if (run.doc) adoptEvidence(run.doc, evidenceDir);
    const attempt = interpretRun({ run, phase, attempt: 1, expected, runDir: this.settings.runDir, evidenceDir, logFile, noopCandidate });
    const result = run.doc?.results.find((item) => item.file === expected.file && item.line === expected.line && item.project === expected.project) ?? null;
    return { attempt, result };
  }

  /** Run exactly one test (file:line + project) in a fresh copy, optionally edited first. */
  async trial(label: string, phase: Phase, attempt: number, expected: ExpectedTest, prepare: ((copyRoot: string) => void) | null, noopCandidate: string | null): Promise<Attempt> {
    this.settings.progress(`  ${phase} ${attempt}/${phase === 'instrumented' ? 1 : 2} · ${expected.file}:${expected.line}${noopCandidate ? ` without ${noopCandidate}` : ''}`);
    const dir = `${label}/${phase}-${attempt}`;
    const { run, evidenceDir, logFile } = await this.execute(dir, [fileFilter(expected.file, expected.line), '--project', expected.project], prepare, phase, attempt);
    if (run.doc) adoptEvidence(run.doc, evidenceDir);
    return interpretRun({ run, phase, attempt, expected, runDir: this.settings.runDir, evidenceDir, logFile, noopCandidate });
  }

  dispose(): void {
    removeTree(this.tempRoot);
    this.forgetExitHook();
  }
}

/** Move the video, trace and screenshot to stable names at the top of the trial's evidence dir. */
function adoptEvidence(doc: ReporterDoc, evidenceDir: string): void {
  const names: Record<string, string> = { video: 'video.webm', trace: 'trace.zip', screenshot: 'screenshot.png' };
  for (const result of doc.results) {
    for (const attachment of result.attachments) {
      const target = names[attachment.name];
      if (!target || !existsSync(attachment.path)) continue;
      const destination = join(evidenceDir, target);
      if (existsSync(destination)) continue;
      renameSync(attachment.path, destination);
      attachment.path = destination;
    }
  }
}
