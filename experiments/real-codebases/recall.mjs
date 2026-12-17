#!/usr/bin/env node
// Crude miss detector: commits whose test diff removes more expect(...) lines than it adds, but where
// compare reported no assertion/test finding. Candidates only; each needs a manual look.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const EXP = new URL('.', import.meta.url).pathname;
const rows = readFileSync(join(EXP, 'results.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.exit === 0 || r.exit === 1);
const EXPECT = /\bexpect(\.soft|\.poll)?\s*\(/;
const RELEVANT = new Set(['assertion-removed', 'test-removed', 'test-file-removed', 'assertion-replaced', 'assertion-changed', 'expected-value-changed', 'assertion-made-conditional', 'bound-relaxed', 'matcher-relaxed', 'assertion-negated', 'assertion-unawaited', 'helper-changed', 'hook-changed']);
let checked = 0; const candidates = [];
for (const r of rows) {
  const root = join(EXP, 'repos', r.repo.replace('/', '__'));
  const scope = posix.normalize(posix.join(r.project, r.scope));
  const diff = spawnSync('git', ['-C', root, 'diff', '-U0', `${r.sha}^`, r.sha, '--', scope], { encoding: 'utf8', maxBuffer: 256 << 20 }).stdout;
  let removed = 0; let added = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (line.startsWith('-') && EXPECT.test(line)) removed++;
    if (line.startsWith('+') && EXPECT.test(line)) added++;
  }
  checked++;
  const relevant = r.findings.filter((f) => RELEVANT.has(f.rule)).length;
  if (removed > added && relevant === 0) candidates.push({ repo: r.repo, sha: r.sha.slice(0, 9), removed, added, tests: r.testCount, subject: r.subject.slice(0, 70) });
}
console.log(`commits checked: ${checked}`);
console.log(`net-removed expect() lines but no assertion/test finding: ${candidates.length}`);
for (const c of candidates) console.log(`  ${c.repo.padEnd(30)} ${c.sha} -${c.removed}/+${c.added} tests:${c.tests}  ${c.subject}`);
