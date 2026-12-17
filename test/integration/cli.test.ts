import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO, json, runCli, tempDir } from './helpers.ts';

const block = (text: string) => text.split('<!-- pw-audit:begin').length - 1;

test('--help and --version exit 0; unknown commands and bad options exit 2', async () => {
  assert.equal((await runCli(DEMO, ['--help'])).code, 0);
  assert.match((await runCli(DEMO, ['--version'])).stdout, /^\d+\.\d+\.\d+/);
  assert.equal((await runCli(DEMO, ['explode'])).code, 2);
  assert.equal((await runCli(DEMO, ['audit', 'tests/dropdown.spec.ts', '--run-timeout', 'soon'])).code, 2);
  assert.equal((await runCli(DEMO, ['audit', '--no-such-flag'])).code, 2);
});

test('paths outside the project root are rejected', async () => {
  const result = await runCli(DEMO, ['scan', '../../package.json']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /outside the project root/);
});

test('scan lists candidates without running project code', async () => {
  const result = await runCli(DEMO, ['scan', 'tests/', '--json']);
  assert.equal(result.code, 0);
  const doc = json<{ files: Array<{ file: string; candidates: Array<{ id: string; location: { line: number } }>; reviewItems: Array<{ kind: string }> }> }>(result.stdout);
  const byFile = Object.fromEntries(doc.files.map((file) => [file.file, file]));
  assert.equal(byFile['tests/dropdown.spec.ts']?.candidates[0]?.location.line, 14);
  assert.equal(byFile['tests/clean.spec.ts']?.candidates.length, 0);
  assert.equal(byFile['tests/mock.spec.ts']?.reviewItems[0]?.kind, 'network-mock');
});

test('report without a prior audit is a stable error', async () => {
  const result = await runCli(tempDir(), ['report']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /no-report/);
});

test('init previews by default and writes nothing', async () => {
  const dir = tempDir();
  const result = await runCli(dir, ['init', '--agent', 'both']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /preview; nothing written/);
  assert.throws(() => readFileSync(join(dir, 'AGENTS.md')));
});

test('init --write twice: one block per file, existing content preserved', async () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'CLAUDE.md'), '# Team rules\n\nUse pnpm.\n');
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n\nRun tests before committing.');
  for (let round = 0; round < 2; round += 1) {
    const result = await runCli(dir, ['init', '--agent', 'both', '--write']);
    assert.equal(result.code, 0, result.stderr);
  }
  const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  assert.equal(block(claude), 1);
  assert.equal(block(agents), 1);
  assert.ok(claude.startsWith('# Team rules\n\nUse pnpm.\n'));
  assert.ok(agents.startsWith('# Agents\n\nRun tests before committing.'));
  assert.match(claude, /npm run --silent audit:e2e -- audit/);
});

test('init avoids duplicate guidance when CLAUDE.md imports AGENTS.md', async () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'CLAUDE.md'), '@AGENTS.md\n\nClaude-specific notes.\n');
  const result = await runCli(dir, ['init', '--agent', 'both', '--write']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(block(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')), 0);
  assert.equal(block(readFileSync(join(dir, 'AGENTS.md'), 'utf8')), 1);
  const again = await runCli(dir, ['init', '--agent', 'claude', '--write']);
  assert.equal(again.code, 0);
  assert.equal(block(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')), 0, 'claude install sees the imported block');
});

test('init keeps Claude reading AGENTS.md when only AGENTS.md exists', async () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'AGENTS.md'), '# Shared rules\n');
  assert.equal((await runCli(dir, ['init', '--agent', 'claude', '--write'])).code, 0);
  const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  assert.ok(claude.startsWith('@AGENTS.md\n'));
  assert.equal(block(claude), 1);
});

test('init replaces an unedited block from an older version and keeps the text around it', async () => {
  const dir = tempDir();
  const old = '## pw-audit (an older version of the instructions)\n\nRun the audit.';
  const hash = createHash('sha256').update(old).digest('hex').slice(0, 12);
  const path = join(dir, 'AGENTS.md');
  writeFileSync(path, `# Mine\n\n<!-- pw-audit:begin sha256=${hash} -->\n${old}\n<!-- pw-audit:end -->\n\nAfter the block.\n`);
  const result = await runCli(dir, ['init', '--agent', 'codex', '--write']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const updated = readFileSync(path, 'utf8');
  assert.equal(block(updated), 1);
  assert.ok(updated.startsWith('# Mine\n\n<!-- pw-audit:begin sha256='));
  assert.ok(updated.endsWith('<!-- pw-audit:end -->\n\nAfter the block.\n'));
  assert.doesNotMatch(updated, /an older version/);
  assert.match(updated, /pw-audit compare/, 'the current block, with the compare guidance');
  assert.equal((await runCli(dir, ['init', '--agent', 'codex', '--write'])).code, 0);
  assert.equal(readFileSync(path, 'utf8'), updated, 'running it again changes nothing');
});

test('init refuses symlink targets and hand-edited blocks', async () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'AGENTS.md'), '# real\n');
  symlinkSync('AGENTS.md', join(dir, 'CLAUDE.md'));
  const linked = await runCli(dir, ['init', '--agent', 'claude', '--write']);
  assert.equal(linked.code, 2);
  assert.match(linked.stdout, /symlink/);

  const edited = tempDir();
  assert.equal((await runCli(edited, ['init', '--agent', 'codex', '--write'])).code, 0);
  const path = join(edited, 'AGENTS.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace('Propose the smallest', 'Always propose the smallest'));
  const refused = await runCli(edited, ['init', '--agent', 'codex', '--write']);
  assert.equal(refused.code, 2);
  assert.match(refused.stdout, /edited by hand/);
  assert.match(readFileSync(path, 'utf8'), /Always propose the smallest/, 'user edits survive');
});
