#!/usr/bin/env node
// Static sweep: for each repo, replay recent commits that touched the Playwright tests and run
// `pw-audit compare --static --base C^ --head C`. Executes no project code. Writes results.jsonl.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';

const EXP = new URL('.', import.meta.url).pathname;
const CLI = process.argv[2];
const PER_REPO = Number(process.argv[3] ?? 30);
const ONLY = process.argv[4] ?? null;
const OUT = join(EXP, 'results.jsonl');

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });

for (const line of readFileSync(join(EXP, 'repos.tsv'), 'utf8').trim().split('\n')) {
  const [repo, project, scope, config] = line.split('\t');
  if (ONLY && repo !== ONLY) continue;
  const root = join(EXP, 'repos', repo.replace('/', '__'));
  if (!existsSync(join(root, '.git'))) { console.log(`${repo}: not cloned, skipped`); continue; }
  const cwd = project === '.' ? root : join(root, project);
  const scopeRepo = posix.normalize(posix.join(project, scope));
  const log = git(root, ['log', '--no-merges', '--format=%H%x09%s', '-n', '400', '--', scopeRepo]).stdout.trim().split('\n').filter(Boolean);
  const commits = [];
  for (const entry of log) {
    const [sha, ...subject] = entry.split('\t');
    if (git(root, ['cat-file', '-e', `${sha}^{commit}`]).status !== 0) continue;
    if (git(root, ['cat-file', '-e', `${sha}^1^{commit}`]).status !== 0) continue; // shallow boundary
    commits.push({ sha, subject: subject.join('\t') });
    if (commits.length >= PER_REPO) break;
  }
  console.log(`${repo}: ${commits.length} commits`);
  for (const { sha, subject } of commits) {
    const args = [CLI, 'compare', scope, '--base', `${sha}^`, '--head', sha, '--static', '--json', '--config', config];
    const started = Date.now();
    const run = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 180_000, maxBuffer: 256 << 20, env: { ...process.env, NO_COLOR: '1' } });
    const ms = Date.now() - started;
    let summary = null;
    try { summary = JSON.parse(run.stdout); } catch { /* not JSON */ }
    const record = {
      repo, project, scope, sha, subject, exit: run.status, signal: run.signal, ms,
      stderrTail: summary && run.status !== 2 ? undefined : (run.stderr ?? '').slice(-1500),
      status: summary?.status, headline: summary?.headline,
      tests: summary?.tests ? summary.tests.reduce((acc, t) => { acc[t.status] = (acc[t.status] ?? 0) + 1; return acc; }, {}) : null,
      testCount: summary?.tests?.length ?? null,
      files: summary?.files?.length ?? null,
      findings: (summary?.findings ?? []).map((f) => ({
        id: f.id, rule: f.rule, category: f.category, priority: f.priority, confidence: f.confidence, message: f.explanation ?? null,
        file: (f.after ?? f.before)?.file ?? null, line: (f.after ?? f.before)?.line ?? null,
        before: f.before?.snippet ?? null, after: f.after?.snippet ?? null, tests: (f.tests ?? []).length, excluded: (f.excludedTests ?? []).length,
      })),
      identityIssues: (summary?.identityIssues ?? []).map((i) => ({ kind: i.kind, side: i.side, file: i.file, line: i.line, reason: i.reason, blocks: i.blocksReplay })),
      errors: summary?.errors ?? null,
      notices: (summary?.notices ?? []).filter((n) => !/^(Evidence|Recordings|Anything an AI)/.test(n)),
      exclusions: summary?.exclusions ?? null,
    };
    appendFileSync(OUT, `${JSON.stringify(record)}\n`);
    process.stdout.write(`  ${sha.slice(0, 9)} exit ${run.status} ${ms}ms ${record.findings.length} findings ${record.identityIssues.length} identity\n`);
  }
}
