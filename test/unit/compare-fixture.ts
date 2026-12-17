import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildInventory, type Inventory } from '../../src/compare/inventory.ts';
import { loadRevisions, type LoadedRevisions } from '../../src/compare/revisions.ts';
import { analyzeStatic, type StaticResult } from '../../src/compare/static.ts';
import type { StaticFinding } from '../../src/compare/types.ts';

/** Temporary Git repositories for compare unit tests. Removed when the test process exits. */

const created: string[] = [];
process.on('exit', () => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};

export function gitIn(dir: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8', input });
}

export function tempRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pw-audit-cmp-')));
  created.push(dir);
  gitIn(dir, ['init', '-q', '-b', 'main']);
  return dir;
}

export function writeFiles(dir: string, files: Record<string, string | null>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    if (content === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

export function commitAll(dir: string, message: string): string {
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '--allow-empty', '-m', message]);
  return gitIn(dir, ['rev-parse', 'HEAD']).trim();
}

export const IMPORTS = "import { test, expect } from '@playwright/test';\n";

/** A spec file with one describe-less test per entry. */
export function spec(tests: Record<string, string>, prelude = ''): string {
  return IMPORTS + prelude + Object.entries(tests).map(([title, body]) => `\ntest(${JSON.stringify(title)}, async ({ page }) => {\n${body}\n});\n`).join('');
}

export interface Scenario {
  dir: string;
  revisions: LoadedRevisions;
  inventory: Inventory;
  analysis: StaticResult;
}

/** Commit `base`, write `head` into the working tree (null deletes), and run the static stage against HEAD. */
export function scenario(base: Record<string, string>, head: Record<string, string | null>, options: { scope?: string[]; testSupport?: string[] } = {}): Scenario {
  const dir = tempRepo();
  writeFiles(dir, base);
  commitAll(dir, 'base');
  writeFiles(dir, head);
  const revisions = loadRevisions({ cwd: dir, base: 'HEAD', head: null, mergeBase: false });
  try {
    const inventory = buildInventory(revisions.ctx, revisions.base, revisions.head, { scope: options.scope ?? ['tests'], testSupport: options.testSupport ?? [], configRel: null }, revisions.exclusions);
    const analysis = analyzeStatic(revisions.base, revisions.head, inventory, null);
    return { dir, revisions, inventory, analysis };
  } finally {
    revisions.dispose();
  }
}

export function rules(findings: StaticFinding[]): string[] {
  return findings.map((finding) => `${finding.rule}/${finding.priority}`).sort();
}
