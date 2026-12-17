import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { linkEntries, linkNodeModules } from '../workspace/copy.ts';
import { digest } from './findings.ts';
import { readBlobs } from './git.ts';
import { within, type Inventory } from './inventory.ts';
import type { Revision } from './revisions.ts';
import { buildFileModel } from './testmodel.ts';
import { resolveModule } from './trace.ts';
import type { Side, Variant, VariantManifest } from './types.ts';

/**
 * The three disposable inputs of the before/after comparison:
 *   A = base application + base tests, B = head application + head tests,
 *   C = head application with the test tree (test roots) replaced by the base version.
 * Each is a manifest of every file's origin and blob id, written from Git objects (never from
 * the user's working tree), with the project's installed node_modules linked in.
 */

export interface ManifestFile {
  origin: Side;
  mode: string;
  blob: string;
}

export interface VariantPlan {
  variant: Variant;
  files: Map<string, ManifestFile>;
  record: VariantManifest;
  /** Base spec files whose tests cannot be judged in this variant, with the reason (C only). */
  blockedSpecs: Map<string, string>;
}

const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions', 'pnpm', 'workspaces'];
const LOCKFILE = /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

function manifestDigest(files: Map<string, ManifestFile>): string {
  const lines = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, file]) => `${path}\u0000${file.mode}\u0000${file.blob}`);
  return digest(...lines);
}

function dependenciesChanged(base: Revision, head: Revision, inventory: Inventory): string[] {
  const changed: string[] = [];
  for (const file of inventory.files) {
    if (file.role !== 'lockfile' || file.status === 'unchanged') continue;
    const path = file.head ?? file.base!;
    if (LOCKFILE.test(posix.basename(path))) {
      changed.push(path);
      continue;
    }
    const parse = (text: string | null) => {
      try {
        return text === null ? {} : (JSON.parse(text) as Record<string, unknown>);
      } catch {
        return { unparsable: text };
      }
    };
    const before = parse(file.base ? base.text(file.base) : null);
    const after = parse(file.head ? head.text(file.head) : null);
    if (DEPENDENCY_KEYS.some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) || 'unparsable' in before || 'unparsable' in after) {
      changed.push(path);
    }
  }
  return changed;
}

/** Relative imports reachable from a base spec that leave the test roots and differ in the head. */
function sharedConflicts(base: Revision, head: Revision, spec: string, roots: string[]): string[] {
  const conflicts = new Set<string>();
  const seen = new Set<string>([spec]);
  const queue: Array<{ file: string; depth: number }> = [{ file: spec, depth: 0 }];
  while (queue.length > 0) {
    const { file, depth } = queue.shift()!;
    const text = /\.[cm]?[jt]sx?$/.test(file) ? base.text(file) : null;
    if (text === null || depth > 6) continue;
    for (const binding of buildFileModel(file, text).imports.values()) {
      const target = resolveModule(base, file, binding.specifier);
      if (!target || seen.has(target)) continue;
      seen.add(target);
      if (roots.some((root) => within(target, root))) {
        queue.push({ file: target, depth: depth + 1 });
      } else if (base.blob(target) !== head.blob(target)) {
        conflicts.add(target);
      }
    }
  }
  return [...conflicts].sort();
}

/** Build the A, B and C manifests and write each to runDir/variants/<V>.manifest.json. */
export function planVariants(base: Revision, head: Revision, inventory: Inventory, runDir: string): { A: VariantPlan; B: VariantPlan; C: VariantPlan; notices: string[] } {
  const notices: string[] = [];
  const fromRevision = (revision: Revision) => {
    const files = new Map<string, ManifestFile>();
    for (const [path, file] of revision.files) files.set(path, { origin: revision.side, mode: file.mode, blob: file.blob });
    return files;
  };
  const aFiles = fromRevision(base);
  const bFiles = fromRevision(head);
  const roots = inventory.testRoots;
  const cFiles = new Map<string, ManifestFile>();
  for (const [path, file] of bFiles) if (!roots.some((root) => within(path, root))) cFiles.set(path, file);
  for (const [path, file] of aFiles) if (roots.some((root) => within(path, root))) cFiles.set(path, file);

  const deps = dependenciesChanged(base, head, inventory);
  const aIncompatible = deps.length > 0
    ? `Dependencies changed (${deps.join(', ')}): A runs the base application with the dependencies installed in this checkout, which may not match the base. Verify A in a checkout with the base dependencies installed.`
    : null;
  if (deps.length > 0) notices.push(`Dependencies changed (${deps.join(', ')}); B and C use the installed dependencies, which should match the head.`);

  let cIncompatible: string | null = inventory.ownershipProblem;
  if (!cIncompatible && inventory.configRel && base.blob(inventory.configRel) !== head.blob(inventory.configRel)) {
    cIncompatible = `The Playwright config (${inventory.configRel}) changed. It holds both test selection and the application server, so C cannot combine the base test selection with the head application. Commit the config change separately, or compare against a base that already contains it.`;
  }
  const conflicts: Array<{ path: string; reason: string }> = [];
  const blockedSpecs = new Map<string, string>();
  for (const spec of inventory.specs) {
    if (!spec.base) continue;
    const shared = sharedConflicts(base, head, spec.base, roots);
    if (shared.length === 0) continue;
    for (const path of shared) {
      if (!conflicts.some((item) => item.path === path)) {
        conflicts.push({ path, reason: `imported by base tests from outside the test roots (${roots.join(', ') || 'none'}) and changed in the head` });
      }
    }
    blockedSpecs.set(spec.base, `The base test imports ${shared.join(', ')}, which lies outside the test roots and changed in the head, so its owner is ambiguous. If it belongs to the tests, pass --test-support ${shared[0]}; C then uses the base version.`);
  }

  const record = (variant: Variant, files: Map<string, ManifestFile>, incompatible: string | null, variantConflicts: Array<{ path: string; reason: string }>): VariantManifest => {
    const manifestRel = `variants/${variant}.manifest.json`;
    const entries = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, file]) => ({ path, origin: file.origin, mode: file.mode, blob: file.blob }));
    const dig = manifestDigest(files);
    mkdirSync(join(runDir, 'variants'), { recursive: true });
    writeFileSync(join(runDir, manifestRel), `${JSON.stringify({ variant, digest: dig, files: entries }, null, 1)}\n`);
    return {
      variant,
      digest: dig,
      files: files.size,
      fromBase: entries.filter((entry) => entry.origin === 'base').length,
      fromHead: entries.filter((entry) => entry.origin === 'head').length,
      manifest: manifestRel,
      conflicts: variantConflicts,
      incompatible,
      reusedFrom: null,
    };
  };
  const A: VariantPlan = { variant: 'A', files: aFiles, record: record('A', aFiles, aIncompatible, []), blockedSpecs: new Map() };
  const B: VariantPlan = { variant: 'B', files: bFiles, record: record('B', bFiles, null, []), blockedSpecs: new Map() };
  const C: VariantPlan = { variant: 'C', files: cFiles, record: record('C', cFiles, cIncompatible, conflicts), blockedSpecs };
  if (C.record.digest === B.record.digest) C.record.reusedFrom = 'B';
  else if (C.record.digest === A.record.digest) C.record.reusedFrom = 'A';
  if (A.record.digest === B.record.digest) A.record.reusedFrom = 'B';
  return { A, B, C, notices };
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Write a variant from Git blobs into `destination`, then link the project's installed
 * dependencies (pw-audit never installs). Symlinks that would leave the copy are skipped.
 */
export function materializeVariant(plan: VariantPlan, revisions: { base: Revision; head: Revision }, projectRoot: string, destination: string): string[] {
  const skipped: string[] = [];
  mkdirSync(destination, { recursive: true });
  const entries = [...plan.files.entries()].filter(([, file]) => file.mode !== '160000');
  for (const side of ['base', 'head'] as const) {
    const revision = revisions[side];
    const mine = entries.filter(([, file]) => file.origin === side);
    for (let index = 0; index < mine.length; index += 2000) {
      const chunk = mine.slice(index, index + 2000);
      const blobs = readBlobs(revision.ctx, chunk.map(([, file]) => file.blob));
      for (const [path, file] of chunk) {
        const target = join(destination, ...path.split('/'));
        mkdirSync(dirname(target), { recursive: true });
        const content = blobs.get(file.blob) ?? Buffer.alloc(0);
        if (file.mode === '120000') {
          const link = content.toString('utf8');
          if (isAbsolute(link) || !inside(destination, resolve(dirname(target), link))) {
            skipped.push(`${path} (symlink leaving the copy)`);
            continue;
          }
          symlinkSync(link, target);
          continue;
        }
        writeFileSync(target, content);
        if (file.mode === '100755') chmodSync(target, 0o755);
      }
    }
  }
  // Nested node_modules of workspaces inside the project, then the project's (and ancestors') own.
  const dirs = new Set<string>();
  for (const [path] of entries) for (let dir = posix.dirname(path); dir !== '.' && !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  for (const dir of dirs) {
    const nested = join(projectRoot, ...dir.split('/'), 'node_modules');
    if (existsSync(nested) && !existsSync(join(destination, ...dir.split('/'), 'node_modules'))) linkEntries([nested], join(destination, ...dir.split('/'), 'node_modules'));
  }
  linkNodeModules(projectRoot, destination);
  return skipped;
}
