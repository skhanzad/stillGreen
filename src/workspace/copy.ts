import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AuditError } from '../errors.ts';

/**
 * Disposable copies of the working tree. A copy is NOT a security sandbox: tests in it run with
 * the user's privileges. It exists so trials never modify the original repository.
 */
const EXCLUDED_NAMES = new Set([
  '.git', '.hg', '.svn', '.jj', 'node_modules', '.pw-audit', 'test-results', 'playwright-report', 'blob-report',
  '.DS_Store', '.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '.pypirc', '.aws', '.ssh', '.gnupg', '.docker',
  '.claude', '.codex', '.turbo', '.nyc_output', 'coverage', 'credentials.json', '.vercel', '.firebase',
]);
const EXCLUDED_PATTERNS = [/^\.env($|\.(?!example$|sample$|template$))/, /\.(pem|key|p12|pfx|keystore|jks)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/];
const MAX_FILES = 20_000;
const MAX_BYTES = 512 * 1024 * 1024;

export interface CopyPlan {
  projectRoot: string;
  files: string[];
  dirs: string[];
  symlinks: Array<{ path: string; target: string }>;
  /** Nested node_modules directories inside the project, linked read-only into copies. */
  nestedNodeModules: string[];
  excluded: string[];
  bytes: number;
}

export function isExcluded(name: string): boolean {
  return EXCLUDED_NAMES.has(name) || EXCLUDED_PATTERNS.some((pattern) => pattern.test(name));
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Walk the working tree once, validating symlinks and size limits. */
export function planCopy(projectRoot: string, extraExcludes: string[] = []): CopyPlan {
  const root = realpathSync(projectRoot);
  const extra = extraExcludes.map((path) => resolve(projectRoot, path));
  const plan: CopyPlan = { projectRoot: root, files: [], dirs: [], symlinks: [], nestedNodeModules: [], excluded: [], bytes: 0 };
  const walk = (dirRel: string) => {
    const dirAbs = join(root, dirRel);
    for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
      const rel = dirRel ? join(dirRel, entry.name) : entry.name;
      const abs = join(root, rel);
      if (entry.name === 'node_modules' && dirRel !== '' && entry.isDirectory()) {
        plan.nestedNodeModules.push(rel);
        continue;
      }
      if (isExcluded(entry.name) || extra.some((path) => abs === path || abs.startsWith(path + sep))) {
        if (entry.name !== 'node_modules') plan.excluded.push(rel);
        continue;
      }
      if (entry.isSymbolicLink()) {
        const link = readlinkSync(abs);
        const target = resolve(dirname(abs), link);
        const real = existsSync(target) ? realpathSync(target) : target;
        if (!inside(root, real)) {
          throw new AuditError('escaping-symlink', `Refusing to copy the project: symlink ${rel} points outside the project root (${link}).`);
        }
        // Always store a relative target so links in a copy point into the copy, never the original.
        plan.symlinks.push({ path: rel, target: relative(dirname(abs), real) || '.' });
      } else if (entry.isDirectory()) {
        plan.dirs.push(rel);
        walk(rel);
      } else if (entry.isFile()) {
        plan.files.push(rel);
        plan.bytes += lstatSync(abs).size;
      }
      if (plan.files.length > MAX_FILES || plan.bytes > MAX_BYTES) {
        throw new AuditError('copy-too-large', `The project is too large to copy for isolation (>${MAX_FILES} files or >${MAX_BYTES / 1024 / 1024} MB). Run pw-audit from the Playwright project directory.`);
      }
    }
  };
  walk('');
  return plan;
}

function copyFile(source: string, destination: string): void {
  copyFileSync(source, destination, constants.COPYFILE_FICLONE);
}

/** Write the planned tree into `destination` (which must not exist). */
export function materialize(plan: CopyPlan, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const dir of plan.dirs) mkdirSync(join(destination, dir), { recursive: true });
  for (const file of plan.files) copyFile(join(plan.projectRoot, file), join(destination, file));
  for (const link of plan.symlinks) symlinkSync(link.target, join(destination, link.path));
  for (const nested of plan.nestedNodeModules) {
    mkdirSync(dirname(join(destination, nested)), { recursive: true });
    linkEntries([join(plan.projectRoot, nested)], join(destination, nested));
  }
  linkNodeModules(plan.projectRoot, destination);
}

/** Clone an already materialized snapshot (fast path for per-trial copies). */
export function cloneSnapshot(snapshot: string, destination: string): void {
  const walk = (rel: string) => {
    const from = join(snapshot, rel);
    mkdirSync(join(destination, rel), { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const childRel = join(rel, entry.name);
      if (entry.isSymbolicLink()) symlinkSync(readlinkSync(join(snapshot, childRel)), join(destination, childRel));
      else if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) copyFile(join(snapshot, childRel), join(destination, childRel));
    }
  };
  walk('');
}

/**
 * Make dependencies resolvable from the copy without installing anything: link the project's
 * node_modules, merged with ancestor node_modules (hoisted monorepo installs), nearest first.
 */
export function linkNodeModules(projectRoot: string, destination: string): void {
  const sources: string[] = [];
  for (let dir = projectRoot; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules');
    if (existsSync(candidate)) sources.push(candidate);
    if (dirname(dir) === dir) break;
  }
  if (sources.length > 0) linkEntries(sources, join(destination, 'node_modules'));
}

/** Tool caches that dev servers and bundlers write into node_modules; each copy gets its own. */
const NODE_MODULES_CACHES = new Set(['.cache', '.vite', '.vite-temp', '.vitest', '.parcel-cache', '.tmp', '.astro']);

/**
 * A real node_modules directory whose entries are links to the original packages (scopes expanded).
 * Linking the directory itself would let a dev server write its caches (node_modules/.vite,
 * node_modules/.cache) into the user's repository; with per-entry links those land in the copy.
 * Packages stay shared, so a tool that writes inside a package directory still reaches the original.
 */
export function linkEntries(sources: string[], target: string): void {
  mkdirSync(target, { recursive: true });
  const linked = new Set<string>();
  for (const source of sources) {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (NODE_MODULES_CACHES.has(entry.name)) continue;
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        mkdirSync(join(target, entry.name), { recursive: true });
        for (const scoped of readdirSync(join(source, entry.name))) {
          const key = `${entry.name}/${scoped}`;
          if (linked.has(key)) continue;
          linked.add(key);
          symlinkSync(join(source, entry.name, scoped), join(target, entry.name, scoped), 'junction');
        }
      } else if (!linked.has(entry.name)) {
        linked.add(entry.name);
        symlinkSync(join(source, entry.name), join(target, entry.name), 'junction');
      }
    }
  }
}

export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}
