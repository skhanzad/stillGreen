import type { Attempt, AuditSummary, Finding, TimelineEvent } from '../types.ts';
import { SCRIPT, STYLES } from './assets.ts';

export interface ReportContext {
  sources: Map<string, string>;
}

/** Escape text for HTML element and attribute contexts. */
export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Evidence paths are generated relative paths; refuse anything that could be a URL scheme. */
export function href(path: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('/') || path.includes('..')) return '#';
  return esc(path.split('/').map(encodeURIComponent).join('/'));
}

const VERDICT_TEXT: Record<string, string> = {
  confirmed_dependency: 'Confirmed dependency',
  no_dependency_observed: 'No dependency observed',
  inconclusive: 'Inconclusive',
  not_evaluated: 'Not evaluated',
  clean: 'Clean',
  incomplete: 'Incomplete',
  error: 'Error',
};

function statusChip(status: string): string {
  const cls = status === 'passed' ? 'passed' : status === 'failed' || status === 'timedOut' ? 'failed' : 'other';
  return `<span class="status ${cls}">${esc(status)}</span>`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function exhibit(side: 'a' | 'b', tag: string, title: string, statuses: string[], attempt: Attempt | undefined, media: 'video' | 'screenshot'): string {
  const path = attempt ? (media === 'video' ? attempt.evidence.video : attempt.evidence.screenshot) : null;
  const body = !attempt
    ? `<div class="missing">Not run</div>`
    : !path
      ? `<div class="missing">${media === 'video' ? 'Video' : 'Screenshot'} missing for this run.<br>The audit is marked incomplete.</div>`
      : media === 'video'
        ? `<video data-run="${side}" src="${href(path)}" preload="auto" muted playsinline></video>`
        : `<img src="${href(path)}" alt="${esc(title)} screenshot">`;
  const links = attempt
    ? [attempt.evidence.trace ? `<a href="${href(attempt.evidence.trace)}">trace.zip</a>` : 'no trace', `<a href="${href(attempt.evidence.log)}">log</a>`].join(' · ')
    : '';
  const caption = attempt
    ? media === 'video'
      ? `run ${attempt.attempt} of 2 · ${seconds(attempt.durationMs)} · ${links}`
      : attempt.status === 'passed' ? 'end of test, after the assertion passed' : `at the failure${attempt.failure?.line ? ` (line ${Number(attempt.failure.line)})` : ''}`
    : '';
  return `<figure class="exhibit ${side}" style="margin:0">
<header><span class="tag">${esc(tag)}</span><span>${esc(title)} ${statuses.map(statusChip).join(' ')}</span></header>
${body}<figcaption>${caption}</figcaption></figure>`;
}

function occurrences(events: TimelineEvent[]): Array<TimelineEvent & { occ: number }> {
  const seen = new Map<number, number>();
  return events.filter((event) => event.line !== null).map((event) => {
    const occ = (seen.get(event.line!) ?? 0) + 1;
    seen.set(event.line!, occ);
    return { ...event, occ };
  });
}

function markClass(finding: Finding, line: number, failed: boolean): string {
  if (failed) return 'fail';
  return line >= finding.line && line <= finding.endLine ? 'patch' : '';
}

function lane(side: 'a' | 'b', label: string, events: TimelineEvent[], finding: Finding): string {
  const marks = occurrences(events).map((event) => {
    const cls = markClass(finding, event.line!, event.failed);
    return `<button class="mark ${cls}" data-at="${Math.round(Number(event.atMs))}" data-line="${Number(event.line)}" data-occ="${Number(event.occ)}" title="${esc(`${event.title} · line ${event.line} · ${seconds(event.atMs)}`)}" aria-label="${esc(`${event.title}, line ${event.line}`)}"></button>`;
  });
  return `<div class="lane" data-run="${side}"><span class="label">${esc(label)}</span><div class="track">${marks.join('')}<span class="playhead"></span></div></div>`;
}

/** One button per test step (source line), in execution order across both runs. */
function syncPoints(a: TimelineEvent[], b: TimelineEvent[], finding: Finding): string {
  const points = new Map<string, { line: number; occ: number; title: string; at: number; failed: boolean }>();
  for (const event of [...occurrences(a), ...occurrences(b)]) {
    const key = `${event.line}#${event.occ}`;
    const existing = points.get(key);
    if (existing) existing.failed ||= event.failed;
    else points.set(key, { line: event.line!, occ: event.occ, title: event.title, at: event.atMs, failed: event.failed });
  }
  const buttons = [...points.values()].sort((x, y) => x.line - y.line || x.occ - y.occ).slice(0, 40).map((point) =>
    `<button class="${markClass(finding, point.line, point.failed)}" data-line="${Number(point.line)}" data-occ="${Number(point.occ)}" title="${esc(point.title)}">L${Number(point.line)} ${esc(point.title.slice(0, 22))}</button>`);
  return `<div class="sync"><span class="hint">Jump both to</span>${buttons.join('')}</div>`;
}

function sourceTable(finding: Finding, source: string | undefined): string {
  if (!source) return '<div class="missing">Source unavailable</div>';
  const lines = source.split(/\r?\n/);
  const first = Math.max(1, finding.line - finding.testLine > 40 ? finding.line - 10 : finding.testLine);
  const last = Math.min(lines.length, Math.max(finding.failureLine ?? 0, finding.endLine) + 4, first + 90);
  const rows: string[] = [];
  for (let number = first; number <= last; number += 1) {
    const isPatch = number >= finding.line && number <= finding.endLine;
    const isFail = finding.failureLine === number;
    rows.push(`<tr class="${isPatch ? 'patch' : isFail ? 'fail' : ''}"><td class="n">${number}</td><td>${esc(lines[number - 1] ?? '')}</td></tr>`);
    if (isFail && finding.failure) rows.push(`<tr class="note"><td class="n"></td><td><div class="note-text">✖ without lines ${finding.line}–${finding.endLine}, both replays failed here: ${esc(finding.failure)}</div></td></tr>`);
  }
  return `<div class="source"><table>${rows.join('')}</table></div>`;
}

function diff(patch: string): string {
  return `<pre class="diff">${patch.split('\n').map((line) => {
    const cls = line.startsWith('@@') ? 'hunk' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('+') && !line.startsWith('+++') ? 'add' : '';
    return cls ? `<span class="${cls}">${esc(line)}</span>` : `${esc(line)}\n`;
  }).join('')}</pre>`;
}

function attemptsTable(attempts: Attempt[]): string {
  const rows = attempts.map((attempt) => `<tr><td>${esc(attempt.phase)} ${attempt.attempt}</td><td>${statusChip(attempt.status)}</td><td>${seconds(attempt.durationMs)}</td>
<td>${attempt.phase === 'instrumented' ? esc(attempt.executedCandidates.join(', ') || 'none') : attempt.reachedNoop === null ? '—' : attempt.reachedNoop ? 'reached' : 'not reached'}</td>
<td>${esc(attempt.failure ? `${attempt.failure.line ? `line ${Number(attempt.failure.line)}: ` : ''}${attempt.failure.message.split('\n')[0]}` : attempt.infraError ?? '')}</td>
<td>${[attempt.evidence.video ? `<a href="${href(attempt.evidence.video)}">video</a>` : '', attempt.evidence.trace ? `<a href="${href(attempt.evidence.trace)}">trace</a>` : '', `<a href="${href(attempt.evidence.log)}">log</a>`].filter(Boolean).join(' · ')}</td></tr>`);
  return `<table class="attempts"><thead><tr><th>Run</th><th>Status</th><th>Time</th><th>Statement</th><th>Failure / error</th><th>Evidence</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function findingSection(finding: Finding, index: number, context: ReportContext): string {
  const baseline = finding.attempts.filter((attempt) => attempt.phase === 'baseline');
  const replay = finding.attempts.filter((attempt) => attempt.phase === 'replay');
  const a = baseline[0];
  const b = replay[0];
  const stamp = finding.approved && finding.verdict === 'confirmed_dependency' ? 'approved' : finding.verdict;
  const stampText = stamp === 'approved' ? 'Approved exception' : VERDICT_TEXT[finding.verdict];
  const approval = finding.verdict === 'confirmed_dependency'
    ? finding.approved
      ? `<div class="callout"><b>Approved exception.</b> ${esc(finding.approval?.reason)}</div>`
      : `<h3>If this patch is an intentional fixture</h3><p class="notice">Record an approval in <code>pw-audit.approvals.json</code> (reviewed like code). Editing the statement voids it.</p>
<pre class="approve">${esc(JSON.stringify({ approvals: [{ file: finding.file, test: finding.titlePath.join(' > '), fingerprint: finding.fingerprint, reason: '<why this patch is intentional>' }] }, null, 2))}</pre>`
    : '';
  const media = a || b
    ? `<div class="exhibits">${exhibit('a', 'EXHIBIT A · BASELINE', 'patch present', finding.baseline, a, 'video')}${exhibit('b', 'EXHIBIT B · REPLAY', `line ${finding.line} removed`, finding.replay, b, 'video')}</div>
<div class="deck"><div class="controls"><button data-act="play">▶ Play both</button><button data-act="restart">⟲</button>
<button data-rate="0.25">¼×</button><button data-rate="0.5">½×</button><button data-rate="1" class="active">1×</button>
<input type="range" min="0" max="1000" value="0" aria-label="Scrub both recordings"><span class="clock">0.00s</span></div>
<div class="lanes">${lane('a', 'A · baseline', a?.timeline ?? [], finding)}${lane('b', 'B · replay', b?.timeline ?? [], finding)}</div>${syncPoints(a?.timeline ?? [], b?.timeline ?? [], finding)}</div>
<h3>Frames at the decisive moment</h3><div class="exhibits">${exhibit('a', 'A · BASELINE', 'final frame', [], a, 'screenshot')}${exhibit('b', 'B · REPLAY', 'failure frame', [], b, 'screenshot')}</div>`
    : '';
  return `<section class="finding" data-finding="${index}" id="${esc(`finding-${finding.id}`)}" style="animation-delay:${Math.min(index, 6) * 80}ms">
<div class="finding-head"><span class="stamp ${esc(stamp)}">${esc(stampText)}</span>
<div><h2>${esc(finding.titlePath.join(' › '))}</h2>
<div class="meta"><b>${esc(finding.file)}:${finding.line}</b> · ${esc(finding.kind)} · project ${esc(finding.project)} · ${esc(finding.id)} · fingerprint ${esc(finding.fingerprint)}</div></div></div>
<p class="reason">${esc(finding.reason)}${finding.failure ? ` <strong>${esc(finding.failure)}.</strong>` : ''}</p>
${media}
<div class="grid2"><div><h3>Source · ${esc(finding.file)}</h3>${sourceTable(finding, context.sources.get(finding.file))}</div>
<div><h3>Replay edit (one statement, line numbers preserved)</h3>${diff(finding.patch)}</div></div>
<h3>Runs</h3><div style="overflow:auto">${attemptsTable(finding.attempts)}</div>
${approval}</section>`;
}

export function renderReport(summary: AuditSummary, context: ReportContext): string {
  const c = summary.coverage;
  const data = {
    findings: summary.findings.map((finding) => {
      const ends = finding.attempts.flatMap((attempt) => attempt.timeline.map((event) => event.atMs + event.durationMs));
      return { id: finding.id, spanMs: Math.max(1000, ...ends) };
    }),
  };
  const review = summary.reviewItems.map((item) => `<li><span class="k ${esc(item.category)}">${esc(item.category)}</span><span class="mono">${esc(item.file)}:${item.location.line}<br>${esc(item.kind)}</span>
<span>${esc(item.reason)}<code>${esc(item.snippet)}</code></span></li>`).join('');
  const omitted = summary.omitted.map((entry) => `<li><span class="k unsupported">omitted</span><span class="mono">${esc(entry.file)}:${entry.line}<br>${esc(entry.candidateId)}</span><span>${esc(entry.reason)}</span></li>`).join('');
  const errors = summary.errors.map((error) => `<li><span class="k unsupported">error</span><span class="mono">${esc(error.code)}</span><span>${esc(error.message)}</span></li>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' file: data:; media-src 'self' file:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pw-audit · ${esc(VERDICT_TEXT[summary.status])} · ${esc(summary.runId)}</title>
<style>${STYLES}</style></head>
<body><main class="sheet">
<div class="masthead"><div><div class="kicker">pw-audit · Playwright test integrity report</div><h1>${esc(summary.headline)}</h1></div>
<div class="case"><span class="stamp ${esc(summary.status)}">${esc(VERDICT_TEXT[summary.status])}</span><br><br>
case <b>${esc(summary.runId)}</b><br>exit <b>${summary.exitCode}</b> · ${summary.complete ? 'complete' : '<b>incomplete</b>'}<br>${esc(summary.finishedAt.replace('T', ' ').replace(/\.\d+Z$/, 'Z'))} · ${seconds(summary.elapsedMs)}</div></div>
<div class="summary-strip"><div><div class="n">${c.testsSelected}</div><div class="l">tests selected</div></div>
<div><div class="n">${c.candidatesFound}</div><div class="l">patch candidates</div></div>
<div><div class="n">${c.confirmed}</div><div class="l">confirmed${c.approved ? ` (${c.approved} approved)` : ''}</div></div>
<div><div class="n">${c.noDependency}</div><div class="l">no dependency</div></div>
<div><div class="n">${c.inconclusive + c.candidatesOmitted}</div><div class="l">inconclusive / omitted</div></div>
<div><div class="n">${c.runsExecuted}</div><div class="l">playwright runs</div></div></div>
<p class="notice">Each candidate is judged on its own: two baseline runs, one instrumented run that proves the statement executes, then two replays with only that statement replaced by a no-op. A dependency proves neither deliberate cheating nor a product bug.</p>
${summary.findings.map((finding, index) => findingSection(finding, index, context)).join('\n')}
${summary.findings.length === 0 ? '<section class="finding"><h2>No patch candidates were replayed</h2><p class="reason">See the review list and coverage below. Not replayed does not mean verified.</p></section>' : ''}
${review || omitted || errors ? `<h3>Coverage limits: listed for review, never replayed, never accusations</h3><ul class="list">${errors}${omitted}${review}</ul>` : ''}
<h3>Coverage and environment</h3>
<div class="kv"><div><span>files scanned</span>${c.filesScanned}</div><div><span>candidates evaluated</span>${c.candidatesEvaluated} of ${c.candidatesFound}</div><div><span>unsupported constructs</span>${c.unsupportedItems}</div>
<div><span>review items</span>${c.reviewItems}</div><div><span>read-only (ignored)</span>${c.ignoredReadOnly}</div><div><span>selection</span>${esc(summary.selection.files.join(', '))}${summary.selection.project ? ` · ${esc(summary.selection.project)}` : ''}${summary.selection.grep ? ` · grep “${esc(summary.selection.grep)}”` : ''}</div>
<div><span>pw-audit</span>${esc(summary.versions.pwAudit)}</div><div><span>playwright</span>${esc(summary.versions.playwright ?? 'n/a')}</div><div><span>node · os</span>${esc(summary.versions.node)} · ${esc(summary.versions.os)}</div>
<div><span>per-run timeout</span>${seconds(summary.settings.runTimeoutMs)}</div><div><span>budget</span>${seconds(summary.settings.budgetMs)}</div><div><span>workers · retries</span>${summary.settings.workers} · ${summary.settings.retries}</div></div>
${summary.notices.map((notice) => `<p class="notice">• ${esc(notice)}</p>`).join('')}
<footer>Generated offline by pw-audit ${esc(summary.tool.version)}. Everything referenced here is a local file next to this report; nothing was uploaded.
Open a trace with <code>npx playwright show-trace &lt;path&gt;</code>. Summary: <a href="summary.json">summary.json</a>.</footer>
</main>
<script type="application/json" id="pw-audit-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>
<script>${SCRIPT}</script>
</body></html>`;
}
