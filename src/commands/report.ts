import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { AuditError } from '../errors.ts';
import { EXIT } from '../types.ts';
import { toPosix } from '../util/text.ts';

interface LatestPointer {
  runId: string;
  report: string | null;
  summary: string;
  exitCode: number;
}

/** Print the latest local HTML report path. Opening a browser happens only with --open. */
export function reportCommand(outputDirOption: string, open: boolean, json: boolean): number {
  const outputDir = resolve(process.cwd(), outputDirOption);
  const pointerPath = join(outputDir, 'latest.json');
  if (!existsSync(pointerPath)) throw new AuditError('no-report', `No audit found in ${outputDirOption}. Run "pw-audit audit <spec>" first.`);
  const pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as LatestPointer;
  if (!pointer.report) throw new AuditError('no-report', `The latest audit (${pointer.runId}) has no HTML report. Summary: ${pointer.summary}`);
  const reportPath = join(outputDir, pointer.report);
  if (!existsSync(reportPath)) throw new AuditError('no-report', `The latest report is missing: ${reportPath}`);
  const shown = toPosix(relative(process.cwd(), reportPath));
  if (json) {
    process.stdout.write(`${JSON.stringify({ runId: pointer.runId, report: shown, summary: toPosix(relative(process.cwd(), join(outputDir, pointer.summary))), exitCode: pointer.exitCode })}\n`);
  } else {
    process.stdout.write(`${shown}\n`);
  }
  if (open) {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(command, [reportPath], { stdio: 'ignore', detached: true }).unref();
  }
  return EXIT.clean;
}
