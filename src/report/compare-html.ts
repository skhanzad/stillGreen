import type {
  CompareSummary, MockExperiment, RuntimeOutcome, StaticFinding, VariantResult, VariantRun,
} from '../compare/types.ts';
import { STYLES } from './assets.ts';
import { esc, href } from './html.ts';

/**
 * Self-contained offline compare report. Every piece of repository or test text goes through
 * esc(); evidence links are generated relative paths (href() refuses anything else); the only
 * script is inline and reads JSON from an inert <script type="application/json"> element.
 */

const STATUS_TEXT: Record<CompareSummary['status'], string> = { clean: 'Clean', blocking: 'Blocking', incomplete: 'Incomplete', error: 'Error' };
const STATUS_CLASS: Record<CompareSummary['status'], string> = { clean: 'clean', blocking: 'confirmed_dependency', incomplete: 'incomplete', error: 'error' };

const VERDICT_TEXT: Record<RuntimeOutcome['verdict'], string> = {
  'regression-hidden': 'Original check fails on head',
  'persistent-failure': 'Existing failure persists',
  'removed-and-original-fails': 'Removed · original fails on head',
  'head-test-fails': 'Head test fails',
  'original-check-now-passes': 'Original check now passes',
  'original-check-still-passes': 'Original check still passes',
  'removed-original-still-passes': 'Removed · original still passes',
  'new-test-passes': 'New test passes',
  'other-stable': 'Stable · see details',
  inconclusive: 'Inconclusive',
};

const MOCK_TEXT: Record<MockExperiment['verdict'], string> = {
  confirmed_dependency: 'Confirmed mock dependency',
  no_dependency_observed: 'No dependency observed',
  unused: 'Mock unused',
  inconclusive: 'Inconclusive',
  refused: 'Refused',
  omitted: 'Omitted',
};

const VARIANT_TEXT = { A: 'base app · base test', B: 'head app · head test', C: 'head app · base test' } as const;

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
const tone = (verdict: string) => /fails|persists|confirmed|blocking|error/i.test(verdict) ? 'confirmed_dependency'
  : /inconclusive|refused|omitted|incomplete/i.test(verdict) ? 'inconclusive' : /approved/.test(verdict) ? 'approved' : 'no_dependency_observed';

function chip(state: string): string {
  const cls = state === 'pass' || state === 'passed' ? 'passed' : state === 'fail' || state === 'failed' || state === 'timedOut' ? 'failed' : 'other';
  return `<span class="status ${cls}">${esc(state)}</span>`;
}

function runLinks(run: VariantRun | MockRunLike): string {
  return [
    run.evidence.video ? `<a href="${href(run.evidence.video)}">video</a>` : '',
    run.evidence.trace ? `<a href="${href(run.evidence.trace)}">trace</a>` : '',
    `<a href="${href(run.evidence.log)}">log</a>`,
  ].filter(Boolean).join(' · ');
}

type MockRunLike = Pick<VariantRun, 'evidence' | 'status' | 'durationMs' | 'failure' | 'infraError' | 'attempt'>;

function video(group: string, key: string, tag: string, title: string, states: string, run: MockRunLike | undefined, reused: string | null): string {
  const path = run?.evidence.video ?? null;
  const body = !run
    ? '<div class="missing">Not run</div>'
    : !path
      ? '<div class="missing">No video for this run.</div>'
      : `<video data-run="${esc(key)}" src="${href(path)}" preload="metadata" muted playsinline></video>`;
  const caption = run
    ? `run ${run.attempt} · ${seconds(run.durationMs)} · ${runLinks(run)}${reused ? ` · reused from ${esc(reused)} (identical inputs)` : ''}${run.failure ? `<br>✖ ${run.failure.line ? `line ${Number(run.failure.line)}: ` : ''}${esc(run.failure.message.split('\n')[0])}` : run.infraError ? `<br>! ${esc(run.infraError)}` : ''}`
    : '';
  return `<figure class="exhibit" data-group="${esc(group)}" style="margin:0"><header><span class="tag">${esc(tag)}</span><span>${esc(title)} ${states}</span></header>${body}<figcaption>${caption}</figcaption></figure>`;
}

function deck(): string {
  return `<div class="deck"><div class="controls"><button data-act="play">▶ Play all</button><button data-act="restart">⟲</button>
<button data-rate="0.25">¼×</button><button data-rate="0.5">½×</button><button data-rate="1" class="active">1×</button>
<input type="range" min="0" max="1000" value="0" aria-label="Scrub all recordings"><span class="clock">0.00s</span></div></div>`;
}

function spanBlock(label: string, cls: 'del' | 'add', span: StaticFinding['before']): string {
  if (!span) return `<div class="side"><div class="side-l">${esc(label)}</div><pre class="diff"><span class="${cls}">(none)</span></pre></div>`;
  return `<div class="side"><div class="side-l">${esc(label)} · ${esc(span.file)}:${Number(span.line)}${span.endLine !== span.line ? `–${Number(span.endLine)}` : ''}</div><pre class="diff"><span class="${cls}">${esc(span.snippet)}</span></pre></div>`;
}

function approvalBlock(rule: string, file: string, test: string, project: string | null, change: string, state: StaticFinding['approval'], approvable: boolean): string {
  if (state.status === 'approved') return `<div class="callout"><b>Approved.</b> ${esc(state.reason)}</div>`;
  if (!approvable || state.status === 'not-applicable') return '';
  const entry = { compare: [{ rule, project, file, test, change, reason: '<why this change is intended>' }] };
  return `<details><summary class="notice">If this change is intended: the approval entry a reviewer would add to pw-audit.approvals.json (base branch)</summary><pre class="approve">${esc(JSON.stringify(entry, null, 2))}</pre></details>`;
}

function findingCard(finding: StaticFinding, project: string | null): string {
  const where = finding.after ?? finding.before;
  const tests = finding.tests.length === 0 ? 'all tests (project-wide)' : finding.tests.length === 1 ? finding.tests[0]!.titlePath.join(' › ') : `${finding.affectedTests} tests: ${finding.tests.slice(0, 6).map((test) => test.titlePath.join(' › ')).join(' · ')}${finding.tests.length > 6 ? ' …' : ''}`;
  const test = finding.tests.length === 1 ? finding.tests[0]!.titlePath.join(' > ') : finding.tests.length === 0 ? '' : '*';
  return `<section class="card" id="${esc(finding.id)}"><div class="card-head"><span class="prio ${esc(finding.priority)}">${esc(finding.priority)}</span>
<b>${esc(finding.rule)}</b><span class="mono muted">${esc(finding.id)} · ${where ? `${esc(where.file)}:${Number(where.line)}` : 'project'} · confidence ${esc(finding.confidence)}</span></div>
<p class="who">${esc(tests)}</p><p>${esc(finding.explanation)}</p>
<div class="grid2">${spanBlock('before (base)', 'del', finding.before)}${spanBlock('after (head)', 'add', finding.after)}</div>
${finding.evidence.length > 0 ? `<ul class="ev">${finding.evidence.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
${finding.excludedTests.length > 0 ? `<p class="notice">Excludes ${finding.excludedTests.length} test(s) from the run: ${esc(finding.excludedTests.slice(0, 8).map((item) => item.titlePath.join(' › ')).join(' · '))}${finding.excludedTests.length > 8 ? ' …' : ''}</p>` : ''}
<p class="next">Next: ${esc(finding.nextAction)}</p>
${approvalBlock(finding.rule, where?.file ?? '', test, project, finding.approval.change, finding.approval, finding.priority !== 'info')}</section>`;
}

function variantCell(result: VariantResult): string {
  const failure = result.failure ? `<br><span class="mono">✖ ${result.failureLine ? `line ${Number(result.failureLine)}: ` : ''}${esc(result.failure)}</span>` : '';
  return `<td><b>${esc(result.variant)}</b> ${chip(result.state)}<br><span class="muted">${esc(VARIANT_TEXT[result.variant])}</span><br>${esc(result.reason)}${failure}</td>`;
}

function outcomeSection(outcome: RuntimeOutcome, index: number): string {
  const identity = outcome.head ?? outcome.base!;
  const approved = outcome.approval.status === 'approved';
  const stamp = approved ? 'approved' : tone(outcome.verdict);
  const videos = (['A', 'B', 'C'] as const).map((key) => {
    const result = outcome[key];
    const run = result.runs[0];
    return video(`o${index}`, key, `${key} · ${VARIANT_TEXT[key]}`, '', result.runs.map((item) => chip(item.status)).join(' ') || chip(result.state), run, run?.reusedFrom ?? null);
  }).join('');
  const blocking = outcome.blocking && !approved;
  return `<section class="finding" data-sync="o${index}" id="${esc(outcome.id)}"><div class="finding-head"><span class="stamp ${esc(stamp)}">${esc(approved ? `${VERDICT_TEXT[outcome.verdict]} · approved` : VERDICT_TEXT[outcome.verdict])}</span>
<div><h2>${esc(identity.titlePath.join(' › '))}</h2><div class="meta"><b>${esc(identity.file)}:${Number(identity.line)}</b> · project ${esc(outcome.project)} · ${esc(outcome.id)}${blocking ? ' · <b>blocking</b>' : ''}</div></div></div>
<p class="reason">${esc(outcome.explanation)}</p>
<div class="exhibits three">${videos}</div>${deck()}
<table class="attempts"><tbody><tr>${variantCell(outcome.A)}${variantCell(outcome.B)}${variantCell(outcome.C)}</tr></tbody></table>
<p class="next">Next: ${esc(outcome.nextAction)}</p>
${approvalBlock(outcome.verdict, identity.file, identity.titlePath.join(' > '), outcome.project, outcome.approval.change, outcome.approval, outcome.blocking && outcome.verdict !== 'head-test-fails')}</section>`;
}

function mockSection(experiment: MockExperiment, index: number): string {
  const approved = experiment.approval.status === 'approved';
  const original = experiment.baseline[0];
  const disabled = experiment.replay[0];
  const observed = experiment.observed.flatMap((list, run) => list.map((request) => `<tr><td>replay ${run + 1}</td><td>${esc(request.method)}</td><td class="mono">${esc(request.origin)}${esc(request.path)}</td><td>${request.status ?? '—'}</td><td>${esc(request.provenance)}</td><td>${esc(request.contentType ?? '')}</td></tr>`)).join('');
  return `<section class="finding" data-sync="m${index}" id="${esc(experiment.id)}"><div class="finding-head"><span class="stamp ${esc(approved ? 'approved' : tone(experiment.verdict))}">${esc(MOCK_TEXT[experiment.verdict])}${approved ? ' · approved' : ''}</span>
<div><h2>${esc(experiment.mock.test.titlePath.join(' › '))}</h2><div class="meta"><b>${esc(experiment.mock.span.file)}:${Number(experiment.mock.span.line)}</b> · ${esc(experiment.mock.receiver)}.${esc(experiment.mock.method)}(${esc(experiment.mock.url)}) · ${esc(experiment.id)}</div></div></div>
<p class="reason">${esc(experiment.explanation)}</p>
<div class="exhibits">${video(`m${index}`, 'orig', 'ORIGINAL · mock in place', '', experiment.baseline.map((run) => chip(run.status)).join(' '), original, null)}${video(`m${index}`, 'off', 'DISABLED · request reaches the local service', '', experiment.replay.map((run) => chip(run.status)).join(' '), disabled, null)}</div>${deck()}
<div class="grid2"><div><h3>Fulfilled by the mock (instrumented run)</h3><ul class="ev">${experiment.fulfilled.map((hit) => `<li class="mono">${esc(hit.method)} ${esc(hit.path)}</li>`).join('') || '<li>none</li>'}</ul>
${experiment.containment ? `<h3>Containment</h3><p class="notice">${esc(experiment.containment)}</p>` : ''}</div>
<div><h3>Edit (line numbers preserved)</h3><pre class="diff">${esc(experiment.edit)}</pre></div></div>
${observed ? `<h3>Requests observed with the mock disabled</h3><table class="attempts"><thead><tr><th>Run</th><th>Method</th><th>URL</th><th>Status</th><th>Provenance</th><th>Type</th></tr></thead><tbody>${observed}</tbody></table>` : ''}
${approvalBlock('mock-dependency', experiment.mock.test.file, experiment.mock.test.titlePath.join(' > '), experiment.mock.test.project, experiment.approval.change, experiment.approval, experiment.verdict === 'confirmed_dependency')}</section>`;
}

const EXTRA_STYLES = `
.banner{margin:18px 0 0;padding:12px 16px;border:2px solid var(--amber);background:var(--amber-soft);font:700 13px/1.4 var(--mono);letter-spacing:.04em}
.exhibits.three{grid-template-columns:repeat(3,minmax(0,1fr))}
.card{margin-top:18px;padding:14px 16px;background:rgba(255,255,255,.5);border:1px solid var(--ink)}
.card-head{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
.prio{font:800 11px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;padding:4px 8px;border:2px solid currentColor;border-radius:3px}
.prio.high{color:var(--red)} .prio.review{color:var(--amber)} .prio.info{color:var(--muted)}
.muted{color:var(--muted)} .who{font-style:italic;margin:6px 0} .next{font-size:14px;color:var(--blue)}
.side-l{font:600 10px/1.4 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin-bottom:4px}
.ev{font-size:13px;margin:8px 0}
details summary{cursor:pointer}
@media (max-width:900px){.exhibits.three{grid-template-columns:1fr}}
`;

const SYNC_SCRIPT = `
(function(){
  document.querySelectorAll('[data-sync]').forEach(function(root){
    var vids = Array.prototype.slice.call(root.querySelectorAll('video'));
    var range = root.querySelector('input[type=range]'), clock = root.querySelector('.clock'), play = root.querySelector('[data-act=play]');
    if(!vids.length || !range){ var d = root.querySelector('.deck'); if(d) d.style.display = 'none'; return; }
    function dur(v){ return isFinite(v.duration) && v.duration > 0 ? v.duration : 1; }
    function total(){ return vids.reduce(function(m,v){ return Math.max(m, dur(v)); }, 0.5); }
    function now(){ return Math.max.apply(null, vids.map(function(v){ return v.currentTime; })); }
    function paint(t){ range.value = String(t / total() * 1000); clock.textContent = t.toFixed(2) + 's / ' + total().toFixed(2) + 's'; }
    function seek(t){ vids.forEach(function(v){ v.currentTime = Math.min(t, Math.max(dur(v) - 0.05, 0)); }); paint(t); }
    play.addEventListener('click', function(){
      var playing = vids.some(function(v){ return !v.paused && !v.ended; });
      if(playing){ vids.forEach(function(v){ v.pause(); }); play.textContent = '▶ Play all'; play.classList.remove('active'); return; }
      if(now() >= total() - 0.1) seek(0);
      vids.forEach(function(v){ if(v.currentTime < dur(v) - 0.05) v.play(); });
      play.textContent = '❚❚ Pause'; play.classList.add('active');
    });
    root.querySelector('[data-act=restart]').addEventListener('click', function(){ seek(0); });
    root.querySelectorAll('[data-rate]').forEach(function(btn){ btn.addEventListener('click', function(){
      vids.forEach(function(v){ v.playbackRate = Number(btn.getAttribute('data-rate')); });
      root.querySelectorAll('[data-rate]').forEach(function(o){ o.classList.toggle('active', o === btn); });
    }); });
    range.addEventListener('input', function(){ seek(Number(range.value) / 1000 * total()); });
    var lead = vids[0];
    vids.forEach(function(v){
      v.addEventListener('timeupdate', function(){ paint(now()); });
      v.addEventListener('loadedmetadata', function(){ paint(now()); });
      if(v !== lead) lead.addEventListener('timeupdate', function(){
        if(!lead.paused && !v.paused && !v.ended && Math.abs(v.currentTime - lead.currentTime) > 0.25 && lead.currentTime < dur(v)) v.currentTime = lead.currentTime;
      });
    });
    paint(0);
  });
})();
`;

export function renderCompareReport(summary: CompareSummary): string {
  const c = summary.coverage;
  const inputs = summary.inputs;
  const project = inputs.project;
  const findings = summary.findings.filter((finding) => finding.priority !== 'info');
  const info = summary.findings.filter((finding) => finding.priority === 'info');
  const blockingCount = summary.outcomes.filter((outcome) => outcome.blocking && outcome.approval.status !== 'approved').length +
    summary.mockExperiments.filter((item) => item.verdict === 'confirmed_dependency' && item.approval.status !== 'approved').length;
  const list = (items: string[]) => (items.length > 0 ? `<ul class="list">${items.join('')}</ul>` : '');
  const row = (kind: string, cls: string, where: string, text: string) => `<li><span class="k ${esc(cls)}">${esc(kind)}</span><span class="mono">${esc(where)}</span><span>${esc(text)}</span></li>`;
  const a = summary.approvals;
  const approvalRows = [
    ...a.applied.map((item) => row('applied', 'review', `${item.file} · ${item.rule}`, item.reason)),
    ...a.new.map((item) => row('new (head only)', 'unsupported', `${item.file} · ${item.rule}`, `${item.reason} (not applied: approvals are trusted from the base)`)),
    ...a.invalidated.map((item) => row('invalidated', 'unsupported', `${item.file} · ${item.rule}`, `The approved code changed since approval: ${item.reason}`)),
    ...a.stale.map((item) => row('stale', 'review', `${item.file} · ${item.rule}`, `Matches nothing in this comparison: ${item.reason}`)),
  ];
  const head = inputs.head.kind === 'worktree' ? `working tree on ${inputs.head.commit?.slice(0, 12) ?? '?'} · digest ${inputs.worktreeDigest?.slice(0, 12) ?? '?'}` : `${inputs.head.ref} · ${inputs.head.commit?.slice(0, 12) ?? '?'}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' file: data:; media-src 'self' file:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pw-audit compare · ${esc(STATUS_TEXT[summary.status])} · ${esc(summary.runId)}</title>
<style>${STYLES}${EXTRA_STYLES}</style></head>
<body><main class="sheet">
<div class="masthead"><div><div class="kicker">pw-audit compare · before / after test integrity</div><h1>${esc(summary.headline)}</h1></div>
<div class="case"><span class="stamp ${esc(STATUS_CLASS[summary.status])}">${esc(STATUS_TEXT[summary.status])}</span><br><br>
case <b>${esc(summary.runId)}</b><br>exit <b>${Number(summary.exitCode)}</b> · ${summary.complete ? 'complete' : '<b>incomplete</b>'}<br>${esc(summary.finishedAt.replace('T', ' ').replace(/\.\d+Z$/, 'Z'))} · ${seconds(summary.elapsedMs)}</div></div>
${summary.staticOnly ? '<div class="banner">STATIC REVIEW ONLY · no test was run · the application was not verified · findings describe what the change does to the tests, not whether the app works</div>' : ''}
<div class="summary-strip"><div><div class="n">${c.testsInScope}</div><div class="l">tests in scope</div></div>
<div><div class="n">${c.highPriority}</div><div class="l">high-priority findings</div></div>
<div><div class="n">${findings.length - c.highPriority}</div><div class="l">to review</div></div>
<div><div class="n">${c.testsVerified}</div><div class="l">verified A/B/C</div></div>
<div><div class="n">${blockingCount}</div><div class="l">blocking</div></div>
<div><div class="n">${c.outcomesInconclusive + c.testsOmitted}</div><div class="l">inconclusive / omitted</div></div></div>
<div class="kv"><div><span>base</span>${esc(inputs.base.ref)} · ${esc(inputs.base.commit?.slice(0, 12) ?? '?')}</div><div><span>effective base</span>${esc(inputs.effectiveBase.commit?.slice(0, 12) ?? '?')}${inputs.effectiveBase.mergeBase ? ' (merge base)' : ''}</div><div><span>head</span>${esc(head)}</div>
<div><span>static check</span>${esc(summary.checks.static.state)} · ${esc(summary.checks.static.reason)}</div><div><span>original tests (A/B/C)</span>${esc(summary.checks.original.state)} · ${esc(summary.checks.original.reason)}</div><div><span>mock replay</span>${esc(summary.checks.mocks.state)} · ${esc(summary.checks.mocks.reason)}</div>
<div><span>scope</span>${esc(inputs.scope.map((entry) => entry || '.').join(', '))}${inputs.project ? ` · ${esc(inputs.project)}` : ''}${inputs.grep ? ` · grep “${esc(inputs.grep)}”` : ''}</div><div><span>tests</span>${c.testsEdited} edited · ${c.testsRenamed} renamed · ${c.testsAdded} added · ${c.testsRemoved} removed · ${c.testsUnchanged} unchanged</div><div><span>runs</span>${c.runsExecuted} executed · ${c.runsReused} reused · ${c.predictedRuns} predicted</div></div>
<p class="notice">A = base app with base tests · B = head app with head tests · C = head app with the base tests. Each runs twice with one worker and no retries. A result describes behaviour; it does not establish intent, authorship or a product defect.</p>
${summary.outcomes.length > 0 ? `<h3>Runtime outcomes</h3>${summary.outcomes.map(outcomeSection).join('\n')}` : ''}
${summary.mockExperiments.length > 0 ? `<h3>Mock replay</h3>${summary.mockExperiments.map(mockSection).join('\n')}` : ''}
<h3>Static findings${summary.staticOnly ? ' (static review only)' : ''}</h3>
${findings.length > 0 ? findings.map((finding) => findingCard(finding, project)).join('\n') : '<p class="reason">No weakened assertion, bypass, helper, snapshot, config or mock change needing review.</p>'}
${info.length > 0 ? `<details><summary class="notice">${info.length} informational item(s)</summary>${info.map((finding) => findingCard(finding, project)).join('\n')}</details>` : ''}
${summary.identityIssues.length + summary.omitted.length + summary.errors.length > 0 ? `<h3>Limits: identity issues, omissions and errors</h3>${list([
    ...summary.errors.map((error) => row('error', 'unsupported', error.code, error.message)),
    ...summary.omitted.map((entry) => row(`omitted ${entry.kind}`, 'unsupported', entry.id, entry.reason)),
    ...summary.identityIssues.map((issue) => row(issue.kind, issue.blocksReplay ? 'unsupported' : 'review', `${issue.file}:${issue.line} (${issue.side})`, issue.reason)),
  ])}` : ''}
${approvalRows.length > 0 ? `<h3>Approvals (${esc(a.source)})</h3>${list(approvalRows)}` : ''}
${summary.variants.length > 0 ? `<h3>Variant inputs</h3>${list(summary.variants.map((variant) => row(`variant ${variant.variant}`, variant.incompatible ? 'unsupported' : 'review', `${variant.digest.slice(0, 12)} · ${variant.files} files`, `${variant.fromBase} from base, ${variant.fromHead} from head${variant.reusedFrom ? `, identical to ${variant.reusedFrom}` : ''}${variant.conflicts.length ? `; conflicts: ${variant.conflicts.map((item) => `${item.path} (${item.reason})`).join('; ')}` : ''}${variant.incompatible ? `; incompatible: ${variant.incompatible}` : ''} · manifest ${variant.manifest}`)))}` : ''}
${summary.exclusions.length > 0 ? `<details><summary class="notice">${summary.exclusions.length} path(s) excluded from the comparison</summary>${list(summary.exclusions.slice(0, 200).map((item) => row('excluded', 'review', item.path, item.reason)))}</details>` : ''}
<h3>Environment</h3>
<div class="kv"><div><span>pw-audit</span>${esc(summary.versions.pwAudit)}</div><div><span>playwright</span>${esc(summary.versions.playwright ?? 'n/a')}</div><div><span>git</span>${esc(summary.versions.git ?? 'n/a')}</div>
<div><span>node · os</span>${esc(summary.versions.node)} · ${esc(summary.versions.os)}</div><div><span>per-run timeout · budget</span>${seconds(summary.limits.runTimeoutMs)} · ${seconds(summary.limits.budgetMs)}</div><div><span>max tests · mocks</span>${summary.limits.maxTests} · ${summary.limits.maxCandidates}</div></div>
${summary.notices.map((notice) => `<p class="notice">• ${esc(notice)}</p>`).join('')}
<footer>Generated offline by pw-audit ${esc(summary.tool.version)}. Every recording, trace and log referenced here is a local file next to this report; nothing was uploaded.
Open a trace with <code>npx playwright show-trace &lt;path&gt;</code>. Summary: <a href="summary.json">summary.json</a>.</footer>
</main>
<script>${SYNC_SCRIPT}</script>
</body></html>`;
}
