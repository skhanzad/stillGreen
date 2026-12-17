import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runAudit } from '../audit/engine.ts';
import { writeAtomic } from '../audit/summary.ts';
import { renderReport } from '../report/html.ts';
import { renderText } from '../report/text.ts';
import { validateSummary } from '../schema/validate.ts';
import { terminateAll } from '../runner/process.ts';
import { AuditError, describeError } from '../errors.ts';
import type { AuditSummary } from '../types.ts';
import { toPosix } from '../util/text.ts';

export interface AuditCommandOptions {
  targets: string[];
  project: string | null;
  grep: string | null;
  config: string | null;
  runTimeoutSec: number;
  budgetSec: number;
  maxCandidates: number;
  outputDir: string;
  passEnv: string[];
  json: boolean;
  quiet: boolean;
}

export const DEFAULT_OUTPUT_DIR = '.pw-audit';
export const GITIGNORE_HEADER = '# pw-audit output: local evidence, never commit';

/**
 * The output directory receives evidence, latest.json and a .gitignore. Refuse anything that would
 * overwrite project files or escape through a symlink: the project root or one of its ancestors,
 * a symlinked output or runs directory, or a path that is not a directory.
 */
export function checkOutputDir(projectRoot: string, outputDir: string): { owned: boolean } {
  const containsProject = (dir: string, root: string) => {
    const fromDir = relative(dir, root);
    return fromDir === '' || !(fromDir === '..' || fromDir.startsWith(`..${sep}`) || isAbsolute(fromDir));
  };
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  if (containsProject(resolve(outputDir), resolve(projectRoot)) || containsProject(real(outputDir), real(projectRoot))) {
    throw new AuditError('invalid-output-dir', `--output-dir must not be the project directory or one of its parents (${outputDir}).`);
  }
  for (const path of [outputDir, join(outputDir, 'runs')]) {
    if (existsSync(path) || isDanglingLink(path)) {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new AuditError('invalid-output-dir', `Refusing to write evidence through a symlink: ${path}`);
      if (!stat.isDirectory()) throw new AuditError('invalid-output-dir', `--output-dir is not a directory: ${path}`);
    }
  }
  // Ours when we create it now, or when an earlier audit already left its pointer or .gitignore there.
  const gitignore = join(outputDir, '.gitignore');
  const owned = !existsSync(outputDir) || existsSync(join(outputDir, 'latest.json')) || existsSync(join(outputDir, 'latest-compare.json')) ||
    (existsSync(gitignore) && readFileSync(gitignore, 'utf8').startsWith(GITIGNORE_HEADER));
  return { owned };
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function auditCommand(options: AuditCommandOptions): Promise<number> {
  const projectRoot = process.cwd();
  const outputDir = resolve(projectRoot, options.outputDir);
  const { owned } = checkOutputDir(projectRoot, outputDir);
  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = () => {
    interrupts += 1;
    if (interrupts === 1) {
      process.stderr.write('\npw-audit: cancelling; stopping Playwright and writing a partial summary…\n');
      controller.abort();
    } else {
      void terminateAll().finally(() => process.exit(3));
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal); // terminal closed: same orderly cancellation
  const progress = options.quiet ? () => {} : (message: string) => process.stderr.write(`${message}\n`);

  try {
    const result = await runAudit({
      projectRoot,
      targets: options.targets,
      project: options.project,
      grep: options.grep,
      config: options.config,
      runTimeoutMs: options.runTimeoutSec * 1000,
      budgetMs: options.budgetSec * 1000,
      maxCandidates: options.maxCandidates,
      outputDir,
      passEnv: options.passEnv,
      signal: controller.signal,
      progress,
    });
    let reportName: string | null = 'report.html';
    let summary = result.builder.build(reportName);
    try {
      writeAtomic(join(result.runDir, reportName), renderReport(summary, { sources: result.sources }));
    } catch (error) {
      reportName = null;
      result.builder.error('report-failed', `Could not render the HTML report: ${describeError(error)}`);
      summary = result.builder.build(reportName);
    }
    const check = validateSummary(summary);
    if (!check.valid) {
      result.builder.error('schema-violation', `Summary failed schema validation: ${check.errors.join('; ')}`);
      summary = result.builder.build(reportName);
    }
    persist(summary, result.runDir, outputDir, owned);
    process.stdout.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : renderText(summary));
    return summary.exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
  }
}

function persist(summary: AuditSummary, runDir: string, outputDir: string, owned: boolean): void {
  writeAtomic(join(runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const pointer = {
    runId: summary.runId,
    runDir: toPosix(relative(outputDir, runDir)),
    summary: toPosix(relative(outputDir, join(runDir, 'summary.json'))),
    report: summary.report ? toPosix(relative(outputDir, join(runDir, summary.report))) : null,
    exitCode: summary.exitCode,
    finishedAt: summary.finishedAt,
  };
  writeAtomic(join(outputDir, 'latest.json'), `${JSON.stringify(pointer, null, 2)}\n`);
  // Only (re)write a .gitignore that pw-audit created: never replace a project's own file.
  const gitignore = join(outputDir, '.gitignore');
  const ours = existsSync(gitignore) && readFileSync(gitignore, 'utf8').startsWith(GITIGNORE_HEADER);
  if (ours || (owned && !existsSync(gitignore))) writeAtomic(gitignore, `${GITIGNORE_HEADER}\n*\n`);
}
