import { posix } from 'node:path';
import type { AuditSummary, Finding } from '../types.ts';

const VERDICT_LABEL: Record<Finding['verdict'], string> = {
  confirmed_dependency: '✖ CONFIRMED DEPENDENCY',
  no_dependency_observed: '✔ NO DEPENDENCY OBSERVED',
  inconclusive: '? INCONCLUSIVE',
  not_evaluated: '· NOT EVALUATED',
};

const EXIT_LABEL: Record<number, string> = {
  0: 'clean',
  1: 'confirmed dependency',
  2: 'configuration or execution error',
  3: 'incomplete or inconclusive',
};

/** Short, plain-text summary for terminals and terminal agents. Paths are relative to the project root. */
export function renderText(summary: AuditSummary): string {
  const at = (path: string) => posix.join(summary.runDir, path);
  const out: string[] = [];
  out.push(`pw-audit ${summary.tool.version} · exit ${summary.exitCode} (${EXIT_LABEL[summary.exitCode]})`);
  out.push(summary.headline);
  for (const finding of summary.findings) {
    out.push('');
    out.push(`${VERDICT_LABEL[finding.verdict]}${finding.approved ? ' (APPROVED EXCEPTION)' : ''}  ${finding.id}  ${finding.file}:${finding.line}  ${finding.kind}`);
    out.push(`  test      ${finding.titlePath.join(' › ')}  [${finding.project}]`);
    out.push(`  baseline  ${finding.baseline.join(', ') || 'not run'}`);
    out.push(`  replay    ${finding.replay.join(', ') || 'not run'}${finding.failure ? `  → ${finding.failure}` : ''}`);
    out.push(`  why       ${finding.reason}`);
    if (finding.approval) out.push(`  approval  ${finding.approval.reason}`);
    const videos = finding.attempts.filter((attempt) => attempt.attempt === 1 && attempt.phase !== 'instrumented' && attempt.evidence.video);
    videos.forEach((attempt, index) => out.push(`  ${index === 0 ? 'evidence' : '        '}  ${attempt.phase} video: ${at(attempt.evidence.video!)}`));
  }
  const review = summary.reviewItems;
  if (review.length > 0) {
    out.push('');
    out.push('Listed for review (not replayed, not accusations):');
    for (const item of review.slice(0, 15)) {
      out.push(`  ${item.category === 'unsupported' ? '! unsupported' : '• review     '}  ${item.file}:${item.location.line}  ${item.kind}: ${item.reason}`);
    }
    if (review.length > 15) out.push(`  … ${review.length - 15} more in the JSON summary`);
  }
  if (summary.omitted.length > 0) {
    out.push('');
    out.push('Omitted candidates (not evaluated):');
    for (const entry of summary.omitted.slice(0, 15)) out.push(`  ${entry.candidateId}  ${entry.file}:${entry.line}  ${entry.reason}`);
  }
  for (const error of summary.errors) out.push(`error [${error.code}] ${error.message}`);
  const c = summary.coverage;
  out.push('');
  out.push(`coverage  ${c.testsSelected} test(s) · ${c.candidatesFound} candidate(s) · ${c.candidatesEvaluated} evaluated · ${c.candidatesOmitted} omitted · ${c.reviewItems} review · ${c.runsExecuted} Playwright runs · ${(summary.elapsedMs / 1000).toFixed(1)}s`);
  if (summary.report) out.push(`report    ${at(summary.report)}`);
  out.push(`summary   ${at('summary.json')}`);
  return `${out.join('\n')}\n`;
}
