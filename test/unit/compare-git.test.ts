import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mergeBase, openRepository, resolveCommit } from '../../src/compare/git.ts';
import { buildInventory } from '../../src/compare/inventory.ts';
import { loadRevisions } from '../../src/compare/revisions.ts';
import { AuditError } from '../../src/errors.ts';
import { commitAll, gitIn, IMPORTS, scenario, spec, tempRepo, writeFiles } from './compare-fixture.ts';

function rejects(fn: () => unknown, code: string, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AuditError, `expected AuditError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function objectCount(dir: string): number {
  const objects = join(dir, '.git', 'objects');
  let count = 0;
  for (const entry of readdirSync(objects)) {
    if (/^[0-9a-f]{2}$/.test(entry)) count += readdirSync(join(objects, entry)).length;
  }
  return count;
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

test('refs: resolves commits and branches, rejects options, unknown refs and remote refs with a fetch hint', () => {
  const dir = tempRepo();
  writeFiles(dir, { 'a.txt': 'a' });
  const first = commitAll(dir, 'one');
  const ctx = openRepository(dir);
  assert.equal(resolveCommit(ctx, 'HEAD', '--base'), first);
  assert.equal(resolveCommit(ctx, 'main', '--base'), first);
  rejects(() => resolveCommit(ctx, '--output=x', '--base'), 'invalid-ref', /looks like an option/);
  rejects(() => resolveCommit(ctx, 'nope', '--base'), 'invalid-ref', /not a commit/);
  rejects(() => resolveCommit(ctx, 'origin/main', '--base'), 'invalid-ref', /never fetches/);
  rejects(() => resolveCommit(ctx, 'a\nb', '--base'), 'invalid-ref');
});

test('merge base: unrelated histories are an actionable error', () => {
  const dir = tempRepo();
  writeFiles(dir, { 'a.txt': 'a' });
  const main = commitAll(dir, 'main');
  gitIn(dir, ['checkout', '-q', '--orphan', 'other']);
  writeFiles(dir, { 'b.txt': 'b' });
  const other = commitAll(dir, 'other');
  const ctx = openRepository(dir);
  rejects(() => mergeBase(ctx, main, other), 'missing-merge-base');
  rejects(() => loadRevisions({ cwd: dir, base: 'main', head: 'other', mergeBase: true }), 'missing-merge-base');
});

test('paths with spaces, Unicode and a leading dash are read literally; renames are detected', () => {
  const name = 'tests/sp ace/ü -x.spec.ts';
  const body = spec({ 'pays in €': "  await page.goto('/');\n  await expect(page.getByTestId('total')).toHaveText('€5');" });
  const result = scenario(
    { [name]: body, 'tests/old name.spec.ts': spec({ kept: "  await expect(page).toHaveTitle('Shop');\n  await expect(page.getByRole('row')).toHaveCount(2);" }) },
    {
      [name]: body.replace("toHaveText('€5')", "toContainText('€5')"),
      'tests/old name.spec.ts': null,
      'tests/new näme.spec.ts': spec({ kept: "  await expect(page).toHaveTitle('Shop');\n  await expect(page.getByRole('row')).toHaveCount(2);" }),
    },
  );
  const modified = result.inventory.files.find((file) => file.head === name);
  assert.equal(modified?.status, 'modified');
  const renamed = result.inventory.files.find((file) => file.head === 'tests/new näme.spec.ts');
  assert.equal(renamed?.status, 'renamed');
  assert.equal(renamed?.base, 'tests/old name.spec.ts');
  const relaxed = result.analysis.findings.find((finding) => finding.rule === 'assertion-relaxed');
  assert.equal(relaxed?.after?.file, name);
  const pair = result.analysis.pairs.find((item) => item.head?.identity.file === 'tests/new näme.spec.ts');
  assert.equal(pair?.status, 'renamed');
  assert.equal(pair?.match?.method, 'renamed-file-and-title');
  assert.equal(result.analysis.findings.filter((finding) => finding.rule === 'test-removed' || finding.rule === 'test-file-removed').length, 0);
});

test('dirty worktree: staged + unstaged edits and untracked files are compared as on disk; status, index and objects are untouched', () => {
  const dir = tempRepo();
  writeFiles(dir, {
    'tests/cart.spec.ts': spec({ total: "  await expect(page.getByTestId('total')).toHaveText('$46.99');" }),
    '.gitignore': 'ignored/\n',
  });
  commitAll(dir, 'base');
  // Stage one edit, then make a second unstaged edit to the same file; add untracked and ignored files.
  writeFiles(dir, { 'tests/cart.spec.ts': spec({ total: "  await expect(page.getByTestId('total')).toHaveText('$49.99');" }) });
  gitIn(dir, ['add', 'tests/cart.spec.ts']);
  writeFiles(dir, {
    'tests/cart.spec.ts': spec({ total: "  await expect(page.getByTestId('total')).toContainText('$46.99');" }),
    'tests/new.spec.ts': spec({ added: "  await expect(page).toHaveURL('/');" }),
    'ignored/secret.spec.ts': spec({ hidden: "  await expect(page).toHaveURL('/');" }),
    'tests/.env': 'TOKEN=abc',
  });
  // The fixture's own `git status` may refresh the index (optional locks); settle it before measuring.
  const status = () => gitIn(dir, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']);
  gitIn(dir, ['status', '--porcelain']);
  const before = {
    status: status(),
    index: sha(join(dir, '.git', 'index')),
    indexMtime: statSync(join(dir, '.git', 'index')).mtimeMs,
    objects: objectCount(dir),
    head: gitIn(dir, ['rev-parse', 'HEAD']),
  };
  const revisions = loadRevisions({ cwd: dir, base: 'HEAD', head: null, mergeBase: false });
  try {
    assert.equal(revisions.head.resolved.kind, 'worktree');
    assert.match(revisions.worktreeDigest ?? '', /^[0-9a-f]{40}$/);
    assert.match(revisions.head.text('tests/cart.spec.ts') ?? '', /toContainText\('\$46\.99'\)/);
    assert.ok(revisions.head.has('tests/new.spec.ts'));
    assert.ok(!revisions.head.has('ignored/secret.spec.ts'));
    assert.ok(!revisions.head.has('tests/.env'));
    assert.ok(revisions.exclusions.some((item) => item.path === 'tests/.env'));
    const inventory = buildInventory(revisions.ctx, revisions.base, revisions.head, { scope: ['tests'], testSupport: [], configRel: null }, revisions.exclusions);
    assert.deepEqual(inventory.specs.map((item) => `${item.status}:${item.head}`).sort(), ['added:tests/new.spec.ts', 'modified:tests/cart.spec.ts']);
  } finally {
    revisions.dispose();
  }
  assert.equal(sha(join(dir, '.git', 'index')), before.index);
  assert.equal(statSync(join(dir, '.git', 'index')).mtimeMs, before.indexMtime);
  assert.equal(status(), before.status);
  assert.equal(objectCount(dir), before.objects);
  assert.equal(gitIn(dir, ['rev-parse', 'HEAD']), before.head);
  assert.match(gitIn(dir, ['diff', '--cached', '--name-only']), /tests\/cart\.spec\.ts/);
});

test('an explicit head reads only that commit, not the working tree', () => {
  const dir = tempRepo();
  writeFiles(dir, { 'tests/a.spec.ts': spec({ one: "  await expect(page).toHaveURL('/a');" }) });
  const base = commitAll(dir, 'base');
  writeFiles(dir, { 'tests/a.spec.ts': spec({ one: "  await expect(page).toHaveURL('/b');" }) });
  const head = commitAll(dir, 'head');
  writeFiles(dir, { 'tests/a.spec.ts': `${IMPORTS}// dirty, must be ignored\n` });
  const revisions = loadRevisions({ cwd: dir, base, head: 'HEAD', mergeBase: false });
  try {
    assert.equal(revisions.head.resolved.commit, head);
    assert.match(revisions.head.text('tests/a.spec.ts') ?? '', /\/b/);
    assert.equal(revisions.worktreeDigest, null);
  } finally {
    revisions.dispose();
  }
});

test('scope: an entry that matches nothing on either side is an error; changed specs outside scope are listed as exclusions', () => {
  const dir = tempRepo();
  writeFiles(dir, { 'tests/a.spec.ts': spec({ one: "  await expect(page).toHaveURL('/a');" }), 'other/b.spec.ts': spec({ two: "  await expect(page).toHaveURL('/b');" }) });
  commitAll(dir, 'base');
  writeFiles(dir, { 'other/b.spec.ts': spec({ two: "  await expect(page).toHaveURL('/c');" }) });
  const revisions = loadRevisions({ cwd: dir, base: 'HEAD', head: null, mergeBase: false });
  try {
    rejects(() => buildInventory(revisions.ctx, revisions.base, revisions.head, { scope: ['missing'], testSupport: [], configRel: null }, revisions.exclusions), 'empty-scope');
    const inventory = buildInventory(revisions.ctx, revisions.base, revisions.head, { scope: ['tests'], testSupport: [], configRel: null }, revisions.exclusions);
    assert.ok(inventory.exclusions.some((item) => item.path === 'other/b.spec.ts' && /outside the compared paths/.test(item.reason)));
    assert.deepEqual(inventory.specs.map((item) => `${item.status}:${item.head}`), ['unchanged:tests/a.spec.ts']);
  } finally {
    revisions.dispose();
  }
});
