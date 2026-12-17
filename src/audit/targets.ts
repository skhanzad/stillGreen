import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AuditError } from '../errors.ts';
import { isExcluded } from '../workspace/copy.ts';
import { toPosix } from '../util/text.ts';

const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;

/** Resolve user-supplied spec paths to project-relative POSIX paths, rejecting anything outside the root. */
export function resolveTargets(projectRoot: string, targets: string[]): string[] {
  if (targets.length === 0) throw new AuditError('no-targets', 'Pass at least one spec file or directory, e.g. tests/dropdown.spec.ts');
  const root = realpathSync(projectRoot);
  const files = new Set<string>();
  for (const target of targets) {
    if (target.includes('\0')) throw new AuditError('invalid-path', 'Paths must not contain NUL bytes.');
    const abs = resolve(projectRoot, target);
    if (!existsSync(abs)) throw new AuditError('invalid-path', `Not found: ${target}`);
    const real = realpathSync(abs);
    const rel = relative(root, real);
    if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      throw new AuditError('invalid-path', `${target} is outside the project root ${projectRoot}.`);
    }
    if (statSync(real).isDirectory()) {
      for (const file of walkSpecs(real)) files.add(toPosix(relative(root, file)));
    } else {
      files.add(toPosix(rel));
    }
  }
  if (files.size === 0) throw new AuditError('no-spec-files', `No *.spec.* or *.test.* files found in: ${targets.join(', ')}`);
  return [...files].sort();
}

function walkSpecs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isExcluded(entry.name)) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSpecs(abs));
    else if (entry.isFile() && SPEC_FILE.test(entry.name)) out.push(abs);
  }
  return out;
}
