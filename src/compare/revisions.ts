import { AuditError } from '../errors.ts';
import {
  excludedReason, freezeWorktree, headCommit, listTree, mergeBase, openRepository, readBlobs, resolveCommit, toProjectPath, treeOf,
  type GitContext,
} from './git.ts';
import type { Exclusion, ResolvedRevision, Side } from './types.ts';

/** A revision that was resolved: commit and tree are known. */
export type Resolved = ResolvedRevision & { commit: string; tree: string };

export interface RevisionFile {
  mode: string;
  blob: string;
}

/** One side of the comparison: an immutable commit tree or the frozen working tree. */
export class Revision {
  readonly side: Side;
  readonly resolved: Resolved;
  readonly ctx: GitContext;
  /** Project-relative path → mode and blob id (credentials and generated output already removed). */
  readonly files: Map<string, RevisionFile>;
  private readonly cache = new Map<string, Buffer>();

  constructor(side: Side, resolved: Resolved, ctx: GitContext, files: Map<string, RevisionFile>) {
    this.side = side;
    this.resolved = resolved;
    this.ctx = ctx;
    this.files = files;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  blob(path: string): string | null {
    return this.files.get(path)?.blob ?? null;
  }

  /** Load many files in one git process (call before reading them one by one). */
  preload(paths: Iterable<string>): void {
    const wanted = [...paths].map((path) => this.files.get(path)).filter((file): file is RevisionFile => Boolean(file) && file!.mode !== '160000' && !this.cache.has(file!.blob));
    if (wanted.length === 0) return;
    for (const [sha, content] of readBlobs(this.ctx, wanted.map((file) => file.blob))) this.cache.set(sha, content);
  }

  buffer(path: string): Buffer | null {
    const file = this.files.get(path);
    if (!file || file.mode === '160000') return null;
    if (!this.cache.has(file.blob)) this.preload([path]);
    return this.cache.get(file.blob) ?? null;
  }

  text(path: string): string | null {
    return this.buffer(path)?.toString('utf8') ?? null;
  }
}

export interface RevisionOptions {
  cwd: string;
  base: string;
  head: string | null;
  mergeBase: boolean;
}

export interface LoadedRevisions {
  ctx: GitContext;
  base: Revision;
  head: Revision;
  effectiveBase: { commit: string; mergeBase: boolean };
  worktreeDigest: string | null;
  exclusions: Exclusion[];
  dispose: () => void;
}

function filesOf(ctx: GitContext, tree: string, exclusions: Exclusion[], side: Side): Map<string, RevisionFile> {
  const files = new Map<string, RevisionFile>();
  for (const entry of listTree(ctx, tree, ctx.prefix)) {
    const path = toProjectPath(ctx.prefix, entry.path);
    if (path === null || path === '') continue;
    const reason = excludedReason(path);
    if (reason) {
      if (!exclusions.some((item) => item.path === path)) exclusions.push({ path, reason: `${reason} (${side})` });
      continue;
    }
    files.set(path, { mode: entry.mode, blob: entry.sha });
  }
  return files;
}

/**
 * Resolve --base/--head/--merge-base. The head defaults to the frozen working tree (staged,
 * unstaged and untracked-but-not-ignored files) and uses HEAD for ancestry. Nothing is fetched.
 */
export function loadRevisions(options: RevisionOptions): LoadedRevisions {
  const repo = openRepository(options.cwd);
  const baseCommit = resolveCommit(repo, options.base, '--base');
  const exclusions: Exclusion[] = [];
  let ctx = repo;
  let headResolved: Resolved;
  let worktreeDigest: string | null = null;
  let dispose = () => {};
  if (options.head !== null) {
    const commit = resolveCommit(repo, options.head, '--head');
    headResolved = { ref: options.head, kind: 'commit', commit, tree: treeOf(repo, commit) };
  } else {
    const ancestry = headCommit(repo);
    const frozen = freezeWorktree(repo);
    dispose = frozen.dispose;
    ctx = frozen.ctx;
    worktreeDigest = frozen.tree;
    for (const item of frozen.excluded) {
      const path = toProjectPath(repo.prefix, item.path);
      if (path) exclusions.push({ path, reason: `${item.reason} (working tree)` });
    }
    headResolved = { ref: null, kind: 'worktree', commit: ancestry, tree: frozen.tree };
  }
  try {
    const effective = options.mergeBase ? mergeBase(ctx, baseCommit, headResolved.commit) : baseCommit;
    const baseResolved: Resolved = { ref: options.base, kind: 'commit', commit: baseCommit, tree: treeOf(ctx, effective) };
    const base = new Revision('base', baseResolved, ctx, filesOf(ctx, baseResolved.tree, exclusions, 'base'));
    const head = new Revision('head', headResolved, ctx, filesOf(ctx, headResolved.tree, exclusions, 'head'));
    return { ctx, base, head, effectiveBase: { commit: effective, mergeBase: options.mergeBase }, worktreeDigest, exclusions, dispose };
  } catch (error) {
    dispose();
    if (error instanceof AuditError) throw error;
    throw error;
  }
}
