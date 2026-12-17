import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Locate the installed package root by walking up from this module until a package.json
 * named "stillgreen" is found. This works from src/ (tests), dist/ (npm) and the single-file
 * bundle shipped inside the Python wheel, whose layout mirrors the npm package.
 */
function findPackageRoot(start: string): string {
  let dir = start;
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown };
        if (pkg.name === 'stillgreen') return dir;
      } catch {
        // Not our manifest; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('stillgreen: cannot locate the package root (package.json named "stillgreen").');
    dir = parent;
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));

export const PACKAGE_ROOT: string = findPackageRoot(HERE);
export const PACKAGE_JSON_PATH: string = join(PACKAGE_ROOT, 'package.json');
export const SCHEMA_PATH: string = join(PACKAGE_ROOT, 'schema', 'audit-summary.schema.json');
export const COMPARE_SCHEMA_PATH: string = join(PACKAGE_ROOT, 'schema', 'compare-summary.schema.json');
export const INSTRUCTIONS_PATH: string = join(PACKAGE_ROOT, 'integrations', 'agent-instructions.md');

/** The reporter is plain CommonJS so Playwright can load it from any install layout. */
export const REPORTER_PATH: string = [
  join(PACKAGE_ROOT, 'dist', 'reporter', 'pw-audit-reporter.cjs'),
  join(PACKAGE_ROOT, 'src', 'reporter', 'pw-audit-reporter.cjs'),
].find((path) => existsSync(path)) ?? join(PACKAGE_ROOT, 'dist', 'reporter', 'pw-audit-reporter.cjs');
