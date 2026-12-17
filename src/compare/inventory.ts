import ts from 'typescript';
import { posix } from 'node:path';
import { parseSource } from '../analysis/modules.ts';
import { AuditError } from '../errors.ts';
import { canonical } from './canonical.ts';
import { diffTrees, toProjectPath, type GitContext } from './git.ts';
import type { Revision } from './revisions.ts';
import type { Exclusion, FileChange, FileRole } from './types.ts';

export const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;
const CONFIG_FILE = /^playwright\.config\.[cm]?[jt]s$/;
const LOCKFILES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock']);

export interface SpecFilePair {
  base: string | null;
  head: string | null;
  status: FileChange['status'];
}

export interface Inventory {
  scope: string[];
  files: FileChange[];
  specs: SpecFilePair[];
  testRoots: string[];
  /** Why the test tree cannot be separated from the application, when it cannot. */
  ownershipProblem: string | null;
  configRel: string | null;
  exclusions: Exclusion[];
}

/** Validate user paths: project-relative, inside the project, literal (no globbing). */
export function normalizeScope(paths: string[], flag: string): string[] {
  if (paths.length === 0) throw new AuditError('no-targets', 'Pass at least one test file or directory, e.g. pw-audit compare tests/ --base origin/main');
  return paths.map((raw) => {
    if (raw.includes('\0')) throw new AuditError('invalid-path', 'Paths must not contain NUL bytes.');
    if (posix.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) throw new AuditError('invalid-path', `${flag} paths must be relative to the project directory (got ${raw}).`);
    const normalized = posix.normalize(raw.split('\\').join('/')).replace(/\/+$/, '');
    if (normalized === '..' || normalized.startsWith('../')) throw new AuditError('invalid-path', `${raw} is outside the project directory.`);
    return normalized === '.' ? '' : normalized;
  });
}

export function within(path: string, root: string): boolean {
  return root === '' || path === root || path.startsWith(`${root}/`);
}

export function roleOf(path: string, roots: string[], configRel: string | null): FileRole {
  const name = posix.basename(path);
  if (path === configRel || (!path.includes('/') && CONFIG_FILE.test(name))) return 'config';
  if (!path.includes('/') && LOCKFILES.has(name)) return 'lockfile';
  if (SPEC_FILE.test(name)) return 'spec';
  if (/(^|\/)[^/]*-snapshots\//.test(path) || /(^|\/)__snapshots__\//.test(path) || name.endsWith('.snap')) return 'snapshot';
  if (roots.some((root) => root !== '' && within(path, root))) return 'test-support';
  return 'app';
}

/** The literal `testDir` of a Playwright config, relative to the project, when it is a plain string. */
export function configTestDir(configRel: string, source: string): string | null {
  const sf = parseSource(configRel, source);
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found !== null) return;
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'testDir' && ts.isStringLiteralLike(node.initializer)) {
      found = node.initializer.text;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (found === null) return null;
  const joined = posix.normalize(posix.join(posix.dirname(configRel), found)).replace(/\/+$/, '');
  return joined === '.' ? '' : joined.startsWith('..') ? null : joined;
}

/** Top-level properties of the exported config object, as canonical text (for change review). */
export function configProperties(configRel: string, source: string): Map<string, string> {
  const sf = parseSource(configRel, source);
  const props = new Map<string, string>();
  const take = (object: ts.ObjectLiteralExpression) => {
    for (const property of object.properties) {
      if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
        const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : property.name.getText(sf);
        props.set(name, canonical(property, sf));
      }
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isExportAssignment(node)) {
      let expression: ts.Expression = node.expression;
      if (ts.isCallExpression(expression) && expression.arguments[0]) expression = expression.arguments[0];
      if (ts.isObjectLiteralExpression(expression)) take(expression);
      return;
    }
    if (ts.isBinaryExpression(node) && node.left.getText(sf) === 'module.exports') {
      let expression: ts.Expression = node.right;
      if (ts.isCallExpression(expression) && expression.arguments[0]) expression = expression.arguments[0];
      if (ts.isObjectLiteralExpression(expression)) take(expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return props;
}

export interface InventoryOptions {
  scope: string[];
  testSupport: string[];
  configRel: string | null;
}

export function buildInventory(ctx: GitContext, base: Revision, head: Revision, options: InventoryOptions, exclusions: Exclusion[]): Inventory {
  const scope = options.scope;
  for (const entry of scope) {
    const matches = (files: Map<string, unknown>) => [...files.keys()].some((path) => within(path, entry));
    if (!matches(base.files) && !matches(head.files)) {
      throw new AuditError('empty-scope', `"${entry || '.'}" matches no file in the base (${base.resolved.commit.slice(0, 12)}) or the head (${head.resolved.kind === 'worktree' ? 'working tree' : head.resolved.commit.slice(0, 12)}).`);
    }
  }
  const inScope = (path: string | null) => path !== null && scope.some((entry) => within(path, entry));
  const configRel = options.configRel ?? [...head.files.keys(), ...base.files.keys()].find((path) => CONFIG_FILE.test(path)) ?? null;

  // Test roots: directories in scope (a file's directory), the literal testDir, and --test-support paths.
  const roots = new Set<string>();
  for (const entry of scope) {
    const isFile = base.has(entry) || head.has(entry);
    if (!isFile) roots.add(entry);
    else {
      const dir = posix.dirname(entry);
      if (dir !== '.') roots.add(dir);
      else {
        roots.add(entry);
        roots.add(`${entry}-snapshots`);
      }
    }
  }
  if (configRel) {
    const source = head.text(configRel) ?? base.text(configRel);
    const testDir = source ? configTestDir(configRel, source) : null;
    if (testDir !== null && testDir !== '') roots.add(testDir);
  }
  for (const support of options.testSupport) roots.add(support);
  const sorted = [...roots].sort((a, b) => a.length - b.length);
  const testRoots = sorted.filter((root, index) => !sorted.slice(0, index).some((outer) => outer !== root && within(root, outer)));
  const ownershipProblem = testRoots.includes('')
    ? 'A test root is the project directory itself, so the test tree cannot be separated from the application for variant C. Pass a test directory (for example tests/) or --test-support paths.'
    : null;

  const files: FileChange[] = [];
  const seen = new Set<string>();
  for (const diff of diffTrees(ctx, base.resolved.tree, head.resolved.tree, ctx.prefix)) {
    const from = diff.from === null ? null : toProjectPath(ctx.prefix, diff.from);
    const to = diff.to === null ? null : toProjectPath(ctx.prefix, diff.to);
    const basePath = from !== null && base.has(from) ? from : null;
    const headPath = to !== null && head.has(to) ? to : null;
    if (basePath === null && headPath === null) continue; // excluded on both sides
    const status: FileChange['status'] = diff.status === 'R' && basePath && headPath ? 'renamed'
      : basePath === null ? 'added' : headPath === null ? 'removed' : 'modified';
    if (diff.status === 'C' && basePath && headPath) {
      // A copy keeps its source: record the new file as added.
      files.push({ status: 'added', base: null, head: headPath, role: roleOf(headPath, testRoots, configRel), similarity: diff.similarity, inScope: inScope(headPath) });
      seen.add(`h:${headPath}`);
      continue;
    }
    const path = headPath ?? basePath!;
    files.push({
      status,
      base: basePath,
      head: headPath,
      role: roleOf(path, testRoots, configRel),
      similarity: status === 'renamed' ? diff.similarity : null,
      inScope: inScope(basePath) || inScope(headPath),
    });
    if (basePath) seen.add(`b:${basePath}`);
    if (headPath) seen.add(`h:${headPath}`);
  }
  // Unchanged spec files inside scope are part of the comparison (app-only changes still run them).
  for (const path of head.files.keys()) {
    if (seen.has(`h:${path}`) || seen.has(`b:${path}`) || !base.has(path) || !inScope(path) || !SPEC_FILE.test(posix.basename(path))) continue;
    files.push({ status: 'unchanged', base: path, head: path, role: 'spec', similarity: null, inScope: true });
  }
  files.sort((a, b) => (a.head ?? a.base ?? '').localeCompare(b.head ?? b.base ?? ''));
  const specs = files.filter((file) => file.inScope && file.role === 'spec').map((file) => ({ base: file.base, head: file.head, status: file.status }));
  for (const file of files) {
    if (!file.inScope && file.role === 'spec') exclusions.push({ path: file.head ?? file.base!, reason: 'changed spec outside the compared paths' });
  }
  return { scope, files, specs, testRoots, ownershipProblem, configRel, exclusions };
}
