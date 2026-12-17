import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
export const CLI = join(ROOT, 'dist', 'cli.js');
export const DEMO = join(ROOT, 'examples', 'checkout-demo');

const created: string[] = [];
// Each test file runs in its own process: remove its temp dirs when it exits.
// Symlinks inside (node_modules) are removed, never followed. Set PW_AUDIT_KEEP_TEMP=1 to keep them for debugging.
process.on('exit', () => {
  if (process.env.PW_AUDIT_KEEP_TEMP === '1') return;
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(prefix = 'pw-audit-it-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

/** Copy a fixture project to a temp dir and link the repo's node_modules (which has @playwright/test). */
export function makeProject(fixture = 'gates'): string {
  const dir = tempDir();
  cpSync(join(ROOT, 'test', 'fixtures', fixture), dir, {
    recursive: true,
    filter: (source) => !/(test-results|\.pw-audit)/.test(source),
  });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Environment for the CLI under test: the caller's env without provider credentials, plus extras. */
export function cliEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(ANTHROPIC_|OPENAI_|CLAUDE|CODEX_)/.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

export function runCli(cwd: string, args: string[], options: { env?: Record<string, string>; onStderr?: (chunk: string, child: ReturnType<typeof spawn>) => void } = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: options.env ?? cliEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      options.onStderr?.(String(chunk), child);
    });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

export function json<T = Record<string, unknown>>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

/** Processes (any descendant, detached or not) that still carry this audit's run id in their environment. */
export function liveProcessesFor(runId: string): string[] {
  if (process.platform === 'win32') return [];
  const args = process.platform === 'darwin' ? ['-axwwE', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,command='];
  const out = execFileSync('ps', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\n').filter((line) => line.includes(`PW_AUDIT_RUN_ID=${runId}`) && !line.includes(' ps -'));
}

/** Content hash of a directory tree, ignoring pw-audit output and node_modules. */
export function treeHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      if (entry === '.pw-audit' || entry === 'node_modules' || entry === 'test-results') continue;
      const path = join(current, entry);
      const stat = statSync(path);
      hash.update(relative(dir, path));
      if (stat.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

export function allFilesContain(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && statSync(path).size < 20 * 1024 * 1024 && readFileSync(path).includes(needle)) hits.push(path);
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}
