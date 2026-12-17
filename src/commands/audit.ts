import { join, relative, resolve } from 'node:path';
import { runAudit } from '../audit/engine.ts';
import { writeAtomic } from '../audit/summary.ts';
import { renderReport } from '../report/html.ts';
import { renderText } from '../report/text.ts';
import { validateSummary } from '../schema/validate.ts';
import { terminateAll } from '../runner/process.ts';
import { describeError } from '../errors.ts';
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

export async function auditCommand(options: AuditCommandOptions): Promise<number> {
  const projectRoot = process.cwd();
  const outputDir = resolve(projectRoot, options.outputDir);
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
    persist(summary, result.runDir, outputDir);
    process.stdout.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : renderText(summary));
    return summary.exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function persist(summary: AuditSummary, runDir: string, outputDir: string): void {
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
  writeAtomic(join(outputDir, '.gitignore'), '# pw-audit output: local evidence, never commit\n*\n');
}
