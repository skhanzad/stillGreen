import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { AuditError } from '../errors.ts';
import { isExcluded } from '../workspace/copy.ts';

/**
 * Read-only Git access for `pw-audit compare`.
 *
 * - Always an argument array (never a shell), literal pathspecs, NUL-delimited names.
 * - Never checkout, stash, reset, switch branches or write the repository's index.
 * - Never run configured programs: no fsmonitor, external diff, textconv or clean filters
 *   (worktree files are hashed with --no-filters), and never fetch (lazy fetches are disabled).
 * - The frozen working tree is written to a temporary object directory and a temporary index;
 *   the repository's own objects are only read, as alternates.
 */

const GLOBAL_ARGS = [
  '--no-pager', '--literal-pathspecs',
  '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.untrackedCache=false',
  '-c', 'protocol.allow=never', '-c', 'core.hooksPath=/dev/null',
];
/** Variables that would redirect Git to another repository, index or object store. */
const GIT_LOCATION_VARS = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|EXTERNAL_DIFF|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|EXEC_PATH|SSH|SSH_COMMAND|ASKPASS|PAGER)$/;
const MAX_BUFFER = 1024 * 1024 * 1024;
const MAX_FILES = 20_000;
const MAX_BYTES = 512 * 1024 * 1024;

export interface GitContext {
  /** Absolute, real path of the repository's top-level directory. */
  root: string;
  /** Project directory relative to the root, POSIX, without trailing slash ('' for the root itself). */
  prefix: string;
  /** Extra environment (temporary object directory for a frozen working tree). */
  env: Record<string, string>;
}

export interface TreeEntry {
  mode: string;
  type: 'blob' | 'commit' | 'tree';
  sha: string;
  /** Repository-relative POSIX path. */
  path: string;
}

function baseEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || GIT_LOCATION_VARS.test(name)) continue;
    env[name] = value;
  }
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: '0', // read commands never refresh or rewrite the index
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1', // partial clones: a missing object is an error, never a silent fetch
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
    ...extra,
  };
}

export interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export function git(cwd: string, args: string[], options: { env?: Record<string, string>; input?: Buffer | string } = {}): GitResult {
  const result = spawnSync('git', [...GLOBAL_ARGS, ...args], {
    cwd,
    env: baseEnv(options.env ?? {}),
    input: options.input,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new AuditError('git-missing', 'Git is not installed or not on PATH. pw-audit compare needs a local Git (2.30 or newer).');
    throw new AuditError('git-failed', `Could not run git: ${result.error.message}`);
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? Buffer.alloc(0), stderr: (result.stderr ?? Buffer.alloc(0)).toString('utf8') };
}

function gitOk(cwd: string, args: string[], options: { env?: Record<string, string>; input?: Buffer | string } = {}): Buffer {
  const result = git(cwd, args, options);
  if (result.status !== 0) {
    throw new AuditError('git-failed', `git ${args.filter((arg) => !arg.startsWith('-c')).slice(0, 3).join(' ')} failed: ${result.stderr.trim().split('\n').slice(-2).join(' ')}`);
  }
  return result.stdout;
}

export function gitVersion(): string | null {
  try {
    const result = spawnSync('git', ['--version'], { encoding: 'utf8', env: baseEnv({}) });
    return result.status === 0 ? result.stdout.trim().replace(/^git version\s*/, '') : null;
  } catch {
    return null;
  }
}

/** Locate the repository that contains `cwd`. */
export function openRepository(cwd: string): GitContext {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) {
    throw new AuditError('not-a-git-repo', `pw-audit compare must run inside a Git checkout (${top.stderr.trim().split('\n')[0] ?? 'not a git repository'}).`);
  }
  const root = realpathSync(top.stdout.toString('utf8').trim());
  const prefix = gitOk(cwd, ['rev-parse', '--show-prefix']).toString('utf8').trim().replace(/\/$/, '');
  return { root, prefix, env: {} };
}

export function isShallow(ctx: GitContext): boolean {
  const result = git(ctx.root, ['rev-parse', '--is-shallow-repository'], { env: ctx.env });
  return result.status === 0 && result.stdout.toString('utf8').trim() === 'true';
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Resolve a user-supplied ref to a full commit id. Never fetches. */
export function resolveCommit(ctx: GitContext, ref: string, flag: string): string {
  if (ref.trim() === '' || ref.includes('\0') || /[\n\r]/.test(ref)) throw new AuditError('invalid-ref', `${flag} must be a commit, branch or tag name.`);
  if (ref.startsWith('-')) throw new AuditError('invalid-ref', `${flag} "${ref}" looks like an option, not a ref.`);
  const result = git(ctx.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { env: ctx.env });
  const sha = result.stdout.toString('utf8').trim();
  if (result.status !== 0 || !SHA.test(sha)) {
    const shallow = isShallow(ctx) ? ' This is a shallow clone; fetch more history (for example "git fetch --unshallow" or a larger --depth).' : '';
    const remote = ref.includes('/') ? ` If it is a remote branch, run "git fetch" yourself first: pw-audit never fetches.` : '';
    throw new AuditError('invalid-ref', `${flag} "${ref}" is not a commit in this repository.${remote}${shallow}`);
  }
  return sha;
}

export function headCommit(ctx: GitContext): string {
  const result = git(ctx.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { env: ctx.env });
  const sha = result.stdout.toString('utf8').trim();
  if (result.status !== 0 || !SHA.test(sha)) throw new AuditError('invalid-ref', 'HEAD has no commit yet. Commit once before comparing the working tree.');
  return sha;
}

export function treeOf(ctx: GitContext, commit: string): string {
  return gitOk(ctx.root, ['rev-parse', '--verify', `${commit}^{tree}`], { env: ctx.env }).toString('utf8').trim();
}

/** The best common ancestor, or a clear error (shallow history vs unrelated histories). */
export function mergeBase(ctx: GitContext, a: string, b: string): string {
  const result = git(ctx.root, ['merge-base', a, b], { env: ctx.env });
  const sha = result.stdout.toString('utf8').trim().split('\n')[0] ?? '';
  if (result.status === 0 && SHA.test(sha)) return sha;
  if (isShallow(ctx)) {
    throw new AuditError('shallow-history', `No merge base between ${a.slice(0, 12)} and ${b.slice(0, 12)} in this shallow clone. Fetch more history ("git fetch --unshallow", or actions/checkout with fetch-depth: 0). pw-audit never fetches.`);
  }
  throw new AuditError('missing-merge-base', `${a.slice(0, 12)} and ${b.slice(0, 12)} have no common ancestor, so --merge-base cannot be used. Compare the exact endpoints instead (drop --merge-base).`);
}

export function isAncestor(ctx: GitContext, ancestor: string, descendant: string): boolean {
  return git(ctx.root, ['merge-base', '--is-ancestor', ancestor, descendant], { env: ctx.env }).status === 0;
}

/** All blobs (and gitlinks) of a tree, repository-relative, optionally limited to a directory prefix. */
export function listTree(ctx: GitContext, tree: string, prefix: string): TreeEntry[] {
  const out = gitOk(ctx.root, ['ls-tree', '-r', '-z', '--full-tree', tree], { env: ctx.env }).toString('utf8');
  const entries: TreeEntry[] = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, sha] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (!mode || !sha || (type !== 'blob' && type !== 'commit')) continue;
    if (prefix && path !== prefix && !path.startsWith(`${prefix}/`)) continue;
    entries.push({ mode, type, sha, path });
  }
  return entries;
}

/** Read many blobs in one `git cat-file --batch` process. */
export function readBlobs(ctx: GitContext, shas: string[]): Map<string, Buffer> {
  const unique = [...new Set(shas)].filter((sha) => SHA.test(sha));
  const blobs = new Map<string, Buffer>();
  if (unique.length === 0) return blobs;
  const out = gitOk(ctx.root, ['cat-file', '--batch'], { env: ctx.env, input: `${unique.join('\n')}\n` });
  let offset = 0;
  while (offset < out.length) {
    const newline = out.indexOf(0x0a, offset);
    if (newline < 0) break;
    const header = out.subarray(offset, newline).toString('utf8');
    const [sha, type, size] = header.split(' ');
    if (type === 'missing' || !sha) {
      throw new AuditError('missing-object', `Git object ${sha ?? header} is not available locally. pw-audit never fetches; fetch the history yourself and retry.`);
    }
    const length = Number(size);
    const start = newline + 1;
    blobs.set(sha, Buffer.from(out.subarray(start, start + length)));
    offset = start + length + 1;
  }
  return blobs;
}

export interface FileDiff {
  status: 'A' | 'D' | 'M' | 'T' | 'R' | 'C';
  similarity: number | null;
  /** Repository-relative paths. */
  from: string | null;
  to: string | null;
}

/** Name-status diff of two trees with rename detection, limited to `prefix`. */
export function diffTrees(ctx: GitContext, from: string, to: string, prefix: string): FileDiff[] {
  const args = ['diff-tree', '-r', '-z', '--no-ext-diff', '--no-textconv', '--name-status', '-M50%', from, to];
  if (prefix) args.push('--', prefix);
  const out = gitOk(ctx.root, args, { env: ctx.env }).toString('utf8').split('\0');
  const diffs: FileDiff[] = [];
  for (let index = 0; index < out.length;) {
    const code = out[index++];
    if (!code) continue;
    const letter = code[0] as FileDiff['status'];
    const similarity = code.length > 1 ? Number(code.slice(1)) : null;
    if (letter === 'R' || letter === 'C') {
      diffs.push({ status: letter, similarity, from: out[index++] ?? null, to: out[index++] ?? null });
    } else {
      const path = out[index++] ?? null;
      diffs.push({ status: letter, similarity, from: letter === 'A' ? null : path, to: letter === 'D' ? null : path });
    }
  }
  return diffs;
}

function objectDirectories(ctx: GitContext): string[] {
  const objects = gitOk(ctx.root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).toString('utf8').trim();
  const dirs = [objects];
  const alternates = join(objects, 'info', 'alternates');
  if (existsSync(alternates)) {
    for (const line of readFileSync(alternates, 'utf8').split('\n')) {
      const dir = line.trim();
      if (dir && !dir.startsWith('#')) dirs.push(dir.startsWith('/') ? dir : join(objects, dir));
    }
  }
  return dirs;
}

export interface FrozenWorktree {
  ctx: GitContext;
  tree: string;
  excluded: Array<{ path: string; reason: string }>;
  dispose: () => void;
}

/**
 * Freeze the working tree under the project prefix (tracked files as they are on disk, including
 * staged and unstaged edits, plus untracked files that are not ignored) into a Git tree held in a
 * temporary object directory. The repository's index, refs and object store are not written.
 */
export function freezeWorktree(ctx: GitContext): FrozenWorktree {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pw-audit-git-')));
  const dispose = () => rmSync(temp, { recursive: true, force: true });
  try {
    const alternates = objectDirectories(ctx).join(process.platform === 'win32' ? ';' : ':');
    const env = { GIT_OBJECT_DIRECTORY: join(temp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates, GIT_INDEX_FILE: join(temp, 'index') };
    mkdirSync(join(temp, 'objects', 'info'), { recursive: true });
    const pathspec = ctx.prefix ? ['--', ctx.prefix] : [];
    // Read the real index without refreshing it (GIT_OPTIONAL_LOCKS=0): modes and gitlinks of tracked paths.
    const tracked = new Map<string, { mode: string; sha: string }>();
    for (const record of gitOk(ctx.root, ['ls-files', '-z', '--stage', '--cached', ...pathspec]).toString('utf8').split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const [mode, sha] = record.slice(0, tab).split(' ');
      if (mode && sha) tracked.set(record.slice(tab + 1), { mode, sha });
    }
    const untracked = gitOk(ctx.root, ['ls-files', '-z', '--others', '--exclude-standard', ...pathspec]).toString('utf8').split('\0').filter(Boolean);
    const excluded: FrozenWorktree['excluded'] = [];
    const regular: string[] = [];
    const entries: Array<{ mode: string; sha: string; path: string }> = [];
    let bytes = 0;
    for (const path of [...new Set([...tracked.keys(), ...untracked])].sort()) {
      const reason = excludedReason(path);
      if (reason) {
        excluded.push({ path, reason });
        continue;
      }
      const indexEntry = tracked.get(path);
      if (indexEntry?.mode === '160000') {
        entries.push({ mode: '160000', sha: indexEntry.sha, path }); // submodule: its recorded commit
        continue;
      }
      const abs = join(ctx.root, path);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue; // deleted in the working tree
      }
      if (stat.isSymbolicLink()) {
        const sha = gitOk(ctx.root, ['hash-object', '-w', '--no-filters', '--stdin'], { env, input: readlinkSync(abs) }).toString('utf8').trim();
        entries.push({ mode: '120000', sha, path });
      } else if (stat.isFile()) {
        if (path.includes('\n')) {
          excluded.push({ path, reason: 'file name contains a line break' });
          continue;
        }
        bytes += stat.size;
        regular.push(path);
        entries.push({ mode: stat.mode & 0o111 ? '100755' : '100644', sha: '', path });
      }
      if (regular.length > MAX_FILES || bytes > MAX_BYTES) {
        throw new AuditError('copy-too-large', `The working tree under ${ctx.prefix || 'the repository root'} is too large to freeze (>${MAX_FILES} files or >${MAX_BYTES / 1024 / 1024} MB).`);
      }
    }
    if (regular.length > 0) {
      const shas = gitOk(ctx.root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { env, input: `${regular.join('\n')}\n` }).toString('utf8').trim().split('\n');
      if (shas.length !== regular.length) throw new AuditError('git-failed', 'git hash-object returned an unexpected number of ids.');
      const byPath = new Map(regular.map((path, index) => [path, shas[index]!]));
      for (const entry of entries) if (!entry.sha) entry.sha = byPath.get(entry.path)!;
    }
    const indexInfo = entries.map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}\0`).join('');
    gitOk(ctx.root, ['update-index', '-z', '--add', '--index-info'], { env, input: indexInfo });
    const tree = gitOk(ctx.root, ['write-tree'], { env }).toString('utf8').trim();
    return { ctx: { ...ctx, env: { GIT_OBJECT_DIRECTORY: env.GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates } }, tree, excluded, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Never read: credentials, generated evidence, dependencies and build output directories. */
export function excludedReason(repoPath: string): string | null {
  const parts = repoPath.split('/');
  const hit = parts.find((part) => isExcluded(part));
  if (!hit) return null;
  if (hit === 'node_modules') return 'dependencies (node_modules)';
  if (['.pw-audit', 'test-results', 'playwright-report', 'blob-report', 'coverage', '.nyc_output', '.turbo'].includes(hit)) return 'generated output';
  if (['.git', '.hg', '.svn', '.jj'].includes(hit)) return 'version control metadata';
  return 'credentials or secrets';
}

/** Repository path → project-relative path, or null when outside the project directory. */
export function toProjectPath(prefix: string, repoPath: string): string | null {
  if (!prefix) return repoPath;
  return repoPath.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : null;
}

export function toRepoPath(prefix: string, projectPath: string): string {
  return prefix ? posix.join(prefix, projectPath) : projectPath;
}
