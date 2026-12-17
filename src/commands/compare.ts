import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { writeAtomic } from '../audit/summary.ts';
import { runCompare, type CompareOptions, type RuntimeStage } from '../compare/engine.ts';
import type { CompareSummary } from '../compare/types.ts';
import { describeError } from '../errors.ts';
import { renderCompareReport } from '../report/compare-html.ts';
import { renderCompareText } from '../report/compare-text.ts';
import { terminateAll } from '../runner/process.ts';
import { validateCompareSummary } from '../schema/validate.ts';
import { toPosix } from '../util/text.ts';
import { checkOutputDir, GITIGNORE_HEADER } from './audit.ts';

export type CompareCommandOptions = Omit<CompareOptions, 'projectRoot' | 'signal' | 'progress'> & { json: boolean; quiet: boolean };

export const COMPARE_POINTER = 'latest-compare.json';

/**
 * `pw-audit compare`: the static stage always runs; the runtime stage (A/B/C and optional mock
 * replay) runs unless --static. Exactly one JSON document goes to stdout under --json.
 */
export async function compareCommand(options: CompareCommandOptions, runtime: RuntimeStage | null): Promise<number> {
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
  process.on('SIGHUP', onSignal);
  const progress = options.quiet ? () => {} : (message: string) => process.stderr.write(`${message}\n`);
  try {
    const { json: _json, quiet: _quiet, ...rest } = options;
    const result = await runCompare({ ...rest, outputDir, projectRoot, signal: controller.signal, progress }, runtime);
    let reportName: string | null = 'report.html';
    let summary = result.builder.build(reportName);
    try {
      writeAtomic(join(result.runDir, reportName), renderCompareReport(summary));
    } catch (error) {
      reportName = null;
      result.builder.error('report-failed', `Could not render the HTML report: ${describeError(error)}`);
      summary = result.builder.build(reportName);
    }
    const check = validateCompareSummary(summary);
    if (!check.valid) {
      result.builder.error('schema-violation', `Summary failed schema validation: ${check.errors.join('; ')}`);
      summary = result.builder.build(reportName);
    }
    persist(summary, result.runDir, outputDir, owned);
    process.stdout.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : renderCompareText(summary));
    return summary.exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
  }
}

function persist(summary: CompareSummary, runDir: string, outputDir: string, owned: boolean): void {
  writeAtomic(join(runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const pointer = {
    runId: summary.runId,
    command: 'compare',
    runDir: toPosix(relative(outputDir, runDir)),
    summary: toPosix(relative(outputDir, join(runDir, 'summary.json'))),
    report: summary.report ? toPosix(relative(outputDir, join(runDir, summary.report))) : null,
    exitCode: summary.exitCode,
    finishedAt: summary.finishedAt,
  };
  // A separate pointer: `pw-audit report` keeps showing the latest audit; `report --compare` the latest compare.
  writeAtomic(join(outputDir, COMPARE_POINTER), `${JSON.stringify(pointer, null, 2)}\n`);
  const gitignore = join(outputDir, '.gitignore');
  const ours = existsSync(gitignore) && readFileSync(gitignore, 'utf8').startsWith(GITIGNORE_HEADER);
  if (ours || (owned && !existsSync(gitignore))) writeAtomic(gitignore, `${GITIGNORE_HEADER}\n*\n`);
}
