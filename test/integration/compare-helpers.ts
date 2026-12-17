import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary, RuntimeOutcome } from '../../src/compare/types.ts';
import { CLI, cliEnv, json, liveProcessesFor, ROOT, runCli, tempDir, treeHash, type CliResult } from './helpers.ts';

/** Temporary Git repositories built from test/fixtures/compare, and a compare runner that proves the repo is untouched. */

export const FIXTURE = join(ROOT, 'test', 'fixtures', 'compare');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
};
export const git = (dir: string, args: string[]) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' });

export type Edits = Record<string, string | null | ((text: string) => string)>;

export function edit(dir: string, edits: Edits): void {
  for (const [path, change] of Object.entries(edits)) {
    const target = join(dir, path);
    if (change === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof change === 'function' ? change(readFileSync(target, 'utf8')) : change);
  }
}

/** The fixture app as a Git repository, with `base` edits committed. */
export function project(base: Edits = {}, prefix = 'pw-audit-cmp-rt-'): string {
  const dir = tempDir(prefix);
  cpSync(FIXTURE, dir, { recursive: true, filter: (source) => !/(test-results|\.pw-audit)/.test(source) });
  renameSync(join(dir, 'gitignore.txt'), join(dir, '.gitignore'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  git(dir, ['init', '-q', '-b', 'main']);
  edit(dir, base);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

export function commit(dir: string, edits: Edits, message = 'head'): void {
  edit(dir, edits);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

/** Everything a compare run must leave untouched: status, index bytes and mtime, HEAD, every file (and .git). */
export function repoState(dir: string) {
  git(dir, ['--no-optional-locks', 'status', '--porcelain']);
  const index = join(dir, '.git', 'index');
  return {
    status: git(dir, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']),
    index: createHash('sha256').update(readFileSync(index)).digest('hex'),
    indexMtime: statSync(index).mtimeMs,
    head: git(dir, ['rev-parse', 'HEAD']),
    tree: treeHash(dir),
  };
}

/** Run CLI under an outer launcher (e.g. an outer sandbox-exec profile). */
function runUnder(launcher: string[], cwd: string, args: string[], env: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(launcher[0]!, [...launcher.slice(1), process.execPath, CLI, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function compare(dir: string, args: string[], env?: Record<string, string>, launcher?: string[]): Promise<{ code: number | null; summary: CompareSummary; stderr: string }> {
  const before = repoState(dir);
  const result = launcher
    ? await runUnder(launcher, dir, ['compare', ...args, '--json'], env ?? cliEnv())
    : await runCli(dir, ['compare', ...args, '--json'], env ? { env } : {});
  assert.ok(result.stdout.trim().startsWith('{'), `JSON on stdout (stderr: ${result.stderr.slice(-2000)})`);
  const summary = json<CompareSummary>(result.stdout);
  assert.deepEqual(validateCompareSummary(summary).errors, [], 'every compare summary matches the schema');
  assert.deepEqual(repoState(dir), before, 'Git status, index, HEAD and file contents are unchanged');
  assert.deepEqual(liveProcessesFor(summary.runId), [], 'no app or browser process survives');
  return { code: result.code, summary, stderr: result.stderr };
}

export const outcome = (summary: CompareSummary, title: string): RuntimeOutcome => {
  const found = summary.outcomes.find((item) => (item.head ?? item.base)!.titlePath.at(-1) === title);
  assert.ok(found, `an outcome for "${title}" (have: ${summary.outcomes.map((item) => (item.head ?? item.base)!.titlePath.join(' > ')).join(', ')})`);
  return found;
};
export const states = (item: RuntimeOutcome) => `${item.A.state}/${item.B.state}/${item.C.state}`;
export const rules = (summary: CompareSummary) => summary.findings.map((finding) => `${finding.rule}/${finding.priority}`).sort();
