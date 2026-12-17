import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AuditError } from '../errors.ts';
import { buildChildEnv } from '../runner/env.ts';
import { EXIT } from '../types.ts';
import { toPosix } from '../util/text.ts';

interface LatestPointer {
  runId: string;
  report: string | null;
  summary: string;
  exitCode: number;
}

/**
 * Print the latest local HTML report path: the latest audit, or with --compare the latest
 * compare. Opening a browser happens only with --open.
 */
export function reportCommand(outputDirOption: string, open: boolean, json: boolean, compare = false): number {
  const outputDir = resolve(process.cwd(), outputDirOption);
  const kind = compare ? 'compare' : 'audit';
  const pointerPath = join(outputDir, compare ? 'latest-compare.json' : 'latest.json');
  if (!existsSync(pointerPath)) {
    throw new AuditError('no-report', compare
      ? `No compare run found in ${outputDirOption}. Run "pw-audit compare <path> --base <ref>" first.`
      : `No audit found in ${outputDirOption}. Run "pw-audit audit <spec>" first.`);
  }
  let pointer: LatestPointer;
  try {
    pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as LatestPointer;
  } catch {
    throw new AuditError('invalid-pointer', `${pointerPath} is not valid JSON; re-run "pw-audit ${kind}".`);
  }
  if (!pointer.report) throw new AuditError('no-report', `The latest ${kind} (${pointer.runId}) has no HTML report. Summary: ${pointer.summary}`);
  const reportPath = safeReportPath(outputDir, pointer.report, kind);
  if (!existsSync(reportPath)) throw new AuditError('no-report', `The latest report is missing: ${reportPath}`);
  const shown = toPosix(relative(process.cwd(), reportPath));
  if (json) {
    process.stdout.write(`${JSON.stringify({ runId: pointer.runId, report: shown, summary: toPosix(relative(process.cwd(), join(outputDir, pointer.summary))), exitCode: pointer.exitCode })}\n`);
  } else {
    process.stdout.write(`${shown}\n`);
  }
  if (open) {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    // The opener gets the same filtered environment as Playwright: no provider credentials.
    spawn(command, [reportPath], { stdio: 'ignore', detached: true, env: buildChildEnv(process.env, {}, []).env }).unref();
  }
  return EXIT.clean;
}

/**
 * latest.json is just a file in the output directory, possibly committed by someone else. Only
 * accept a report path that stays inside <outputDir>/runs, is an .html file, and is not a symlink,
 * so `report --open` can never be pointed at an arbitrary program.
 */
function safeReportPath(outputDir: string, pointer: unknown, kind: 'audit' | 'compare'): string {
  const invalid = () => new AuditError('invalid-pointer', `The ${kind === 'compare' ? 'latest-compare.json' : 'latest.json'} pointer names an unexpected report path; refusing to use it. Re-run "pw-audit ${kind}".`);
  if (typeof pointer !== 'string' || isAbsolute(pointer) || !pointer.endsWith('.html')) throw invalid();
  const runsDir = join(outputDir, 'runs');
  const candidate = resolve(outputDir, pointer);
  const rel = relative(runsDir, candidate);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw invalid();
  if (existsSync(candidate)) {
    if (lstatSync(candidate).isSymbolicLink()) throw invalid();
    const realRel = relative(realpathSync(runsDir), realpathSync(candidate));
    if (realRel.startsWith(`..${sep}`) || realRel === '..' || isAbsolute(realRel)) throw invalid();
  }
  return candidate;
}
