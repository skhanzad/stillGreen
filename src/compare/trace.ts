import ts from 'typescript';
import { posix } from 'node:path';
import { PLAYWRIGHT_MODULE } from '../analysis/bindings.ts';
import { buildFileModel, type FileModel, type FunctionFacts, type Located } from './testmodel.ts';
import type { Revision } from './revisions.ts';

/**
 * Resolve the helpers a test reaches, on one side of the change, by reading files from that
 * revision only (never from disk, never by running a module resolver or bundler).
 */

const SOURCE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const MAX_DEPTH = 4;

/** Lazily built file models for one revision. */
export class ModelCache {
  readonly revision: Revision;
  private readonly models = new Map<string, FileModel | null>();

  constructor(revision: Revision, seed: Map<string, FileModel> = new Map()) {
    this.revision = revision;
    for (const [path, model] of seed) this.models.set(path, model);
  }

  get(path: string): FileModel | null {
    if (this.models.has(path)) return this.models.get(path)!;
    const text = SOURCE.test(path) ? this.revision.text(path) : null;
    const model = text === null ? null : buildFileModel(path, text);
    this.models.set(path, model);
    return model;
  }
}

/** Resolve a relative import inside the revision (TypeScript `.js` → `.ts` mapping included). */
export function resolveModule(revision: Revision, fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  if (joined === '..' || joined.startsWith('../')) return null;
  const candidates = [joined, ...EXTENSIONS.map((ext) => joined + ext), ...EXTENSIONS.map((ext) => `${joined}/index${ext}`)];
  const stripped = joined.replace(/\.[cm]?jsx?$/, '');
  if (stripped !== joined) candidates.push(...EXTENSIONS.map((ext) => stripped + ext));
  return candidates.find((path) => revision.has(path)) ?? null;
}

/** Path-alias prefixes (`@/`, `~/`, tsconfig `paths`) whose targets cannot be resolved without a bundler. */
export function aliasPrefixes(revision: Revision): string[] {
  const prefixes = ['#', '~/', '@/', '$'];
  const text = revision.text('tsconfig.json');
  if (text) {
    const parsed = ts.parseConfigFileTextToJson('tsconfig.json', text);
    const paths = (parsed.config as { compilerOptions?: { paths?: Record<string, unknown> } } | undefined)?.compilerOptions?.paths;
    if (paths && typeof paths === 'object') {
      for (const key of Object.keys(paths)) {
        const prefix = key.replace(/\*.*$/, '');
        if (prefix) prefixes.push(prefix);
      }
    }
  }
  return prefixes;
}

export interface HelperDef {
  key: string;
  file: string;
  name: string;
  canonical: string;
  located: Located;
  facts: FunctionFacts;
}

export interface OpaqueUse {
  file: string;
  specifier: string;
  name: string;
}

/** Every helper function transitively called from `facts` (depth-limited), keyed `file#name`. */
export function helperClosure(cache: ModelCache, file: string, facts: FunctionFacts, aliases: string[], opaque: OpaqueUse[]): Map<string, HelperDef> {
  const out = new Map<string, HelperDef>();
  const queue: Array<{ file: string; facts: FunctionFacts; depth: number }> = [{ file, facts, depth: 0 }];
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth >= MAX_DEPTH) continue;
    for (const call of item.facts.helperCalls) {
      let target = item.file;
      let name = call.name;
      if (call.import) {
        const specifier = call.import.specifier;
        if (PLAYWRIGHT_MODULE.test(specifier)) continue;
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          const resolved = resolveModule(cache.revision, item.file, specifier);
          if (!resolved) {
            opaque.push({ file: item.file, specifier, name });
            continue;
          }
          target = resolved;
          name = call.import.imported;
        } else {
          if (aliases.some((prefix) => specifier.startsWith(prefix))) opaque.push({ file: item.file, specifier, name });
          continue; // a package: versioned by the lockfile, not by this change
        }
      }
      const key = `${target}#${name}`;
      if (out.has(key)) continue;
      const fn = cache.get(target)?.functions.get(name);
      if (!fn) continue;
      out.set(key, { key, file: target, name, canonical: fn.canonical, located: fn.located, facts: fn.facts });
      queue.push({ file: target, facts: fn.facts, depth: item.depth + 1 });
    }
  }
  return out;
}
