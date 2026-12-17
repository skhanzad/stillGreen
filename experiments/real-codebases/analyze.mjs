#!/usr/bin/env node
// Aggregate results.jsonl: per-repo table, rule distribution, errors, and a stratified review sample.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EXP = new URL('.', import.meta.url).pathname;
const rows = readFileSync(join(EXP, 'results.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const median = (values) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
const count = (items, key) => items.reduce((acc, item) => { const k = key(item); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});

const repos = [...new Set(rows.map((r) => r.repo))];
console.log('| Repo | Commits | Exit 0/1/2/3 | Tests in scope (median) | Median / max time | Findings (high/review/info) | Commits with ≥1 high | Identity issues (median/commit) |');
console.log('|---|---|---|---|---|---|---|---|');
const totals = { commits: 0, findings: 0 };
for (const repo of repos) {
  const rs = rows.filter((r) => r.repo === repo);
  const exits = count(rs, (r) => r.exit);
  const findings = rs.flatMap((r) => r.findings);
  const pr = count(findings, (f) => f.priority);
  const highCommits = rs.filter((r) => r.findings.some((f) => f.priority === 'high')).length;
  totals.commits += rs.length; totals.findings += findings.length;
  console.log(`| ${repo} | ${rs.length} | ${[0, 1, 2, 3].map((e) => exits[e] ?? 0).join('/')} | ${median(rs.map((r) => r.testCount ?? 0))} | ${(median(rs.map((r) => r.ms)) / 1000).toFixed(1)} s / ${(Math.max(...rs.map((r) => r.ms)) / 1000).toFixed(1)} s | ${findings.length} (${pr.high ?? 0}/${pr.review ?? 0}/${pr.info ?? 0}) | ${highCommits} | ${median(rs.map((r) => r.identityIssues.length))} |`);
}
console.log(`\nTotal: ${totals.commits} commit replays, ${totals.findings} findings listed.`);

console.log('\nRules (all repos):');
const all = rows.flatMap((r) => r.findings.map((f) => ({ ...f, repo: r.repo, sha: r.sha })));
const byRule = count(all, (f) => `${f.priority} ${f.rule}`);
for (const [k, v] of Object.entries(byRule).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
console.log('\nRules excluding the single largest commit per repo:');
const capped = rows.filter((r) => { const rs = rows.filter((x) => x.repo === r.repo); const max = Math.max(...rs.map((x) => x.findings.length)); return !(r.findings.length === max && max > 50); });
for (const [k, v] of Object.entries(count(capped.flatMap((r) => r.findings), (f) => `${f.priority} ${f.rule}`)).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);

console.log('\nIdentity issue kinds:', count(rows.flatMap((r) => r.identityIssues), (i) => i.kind));
console.log('Errors:', count(rows.filter((r) => r.exit === 2), (r) => `${r.repo}: ${r.errors?.[0]?.code ?? 'no JSON'}`));
console.log('Truncated summaries:', rows.filter((r) => (r.notices ?? []).some((n) => n.startsWith('Only the first'))).map((r) => `${r.repo}@${r.sha.slice(0, 9)}`));
const otherNotices = count(rows.flatMap((r) => (r.notices ?? []).filter((n) => !n.startsWith('Only the first')).map((n) => n.replace(/[0-9a-f]{7,}/g, '#').replace(/\d+/g, 'N').slice(0, 140))), (n) => n);
console.log('Other notices:', otherNotices);

// Stratified sample for manual review: per rule, spread across repos, at most 4 per rule, skipping the 500-finding outliers.
const sample = [];
const pool = capped.flatMap((r) => r.findings.map((f) => ({ repo: r.repo, project: r.project, sha: r.sha, subject: r.subject, ...f })));
for (const rule of [...new Set(pool.map((f) => f.rule))]) {
  const items = pool.filter((f) => f.rule === rule);
  const seen = new Set();
  for (const f of items) {
    if (seen.has(f.repo)) continue;
    seen.add(f.repo); sample.push(f);
    if (seen.size >= 4) break;
  }
}
writeFileSync(join(EXP, 'sample.json'), JSON.stringify(sample, null, 1));
console.log(`\nReview sample: ${sample.length} findings written to sample.json`);
