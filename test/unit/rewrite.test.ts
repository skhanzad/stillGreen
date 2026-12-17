import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scanSource } from '../../src/analysis/scanner.ts';
import { instrument, noopPatch, replaceWithNoop, verifyInstrumentation, verifyNoopEdit, NOOP_MARKER } from '../../src/analysis/rewrite.ts';

const file = 'tests/dropdown.spec.ts';
const source = readFileSync(fileURLToPath(new URL('../../examples/checkout-demo/tests/dropdown.spec.ts', import.meta.url)), 'utf8');
const candidate = scanSource(file, source).candidates[0]!;

test('no-op replacement preserves line numbers and every other byte', () => {
  const rewritten = replaceWithNoop(source, candidate);
  const before = source.split('\n');
  const after = rewritten.split('\n');
  assert.equal(after.length, before.length);
  // One block statement that keeps a browser round trip on the same page.
  assert.match(after[13]!, new RegExp(`^  \\{ console\\.log\\("${NOOP_MARKER}:dropdown-1"\\); await page\\.evaluate\\(\\(\\) => undefined\\); \\}`));
  assert.equal(after[19], before[19]); // the assertion on line 20 is untouched
  assert.deepEqual(after.slice(17), before.slice(17));
  assert.deepEqual(verifyNoopEdit(file, source, rewritten, candidate), { ok: true, problems: [] });
});

test('edit verification rejects a damaged rewrite', () => {
  const broken = replaceWithNoop(source, candidate).replace('await expect(options).toBeVisible();', '');
  const check = verifyNoopEdit(file, source, broken, candidate);
  assert.equal(check.ok, false);
  assert.ok(check.problems.includes('text after the statement changed'));
});

test('CRLF sources keep their line endings', () => {
  const crlf = source.replace(/\n/g, '\r\n');
  const crlfCandidate = scanSource(file, crlf).candidates[0]!;
  const rewritten = replaceWithNoop(crlf, crlfCandidate);
  assert.equal(rewritten.split('\r\n').length, crlf.split('\r\n').length);
  assert.equal(verifyNoopEdit(file, crlf, rewritten, crlfCandidate).ok, true);
});

test('instrumentation adds one marker per candidate on the same line', () => {
  const instrumented = instrument(source, [candidate]);
  assert.equal(instrumented.split('\n').length, source.split('\n').length);
  assert.match(instrumented.split('\n')[13]!, /^ {2}\{ console\.log\("__pw_audit_hit__:dropdown-1"\); await page\.evaluate/);
  assert.match(instrumented.split('\n')[16]!, /\}\); \}$/);
  assert.equal(verifyInstrumentation(file, source, instrumented, [candidate]).ok, true);
});

test('patch diff shows the removed statement with context', () => {
  const patch = noopPatch(file, source, candidate);
  assert.match(patch, /^--- a\/tests\/dropdown\.spec\.ts/);
  assert.match(patch, /@@ -13,6 \+13,6 @@/);
  assert.match(patch, /\n- {2}await page\.evaluate\(\(\) => \{/);
  assert.match(patch, /\n\+ {2}\{ console\.log\("__pw_audit_noop__:dropdown-1"\)/);
});

test('a braceless if/else body stays valid and conditional after both edits', () => {
  const braceless = `import { test } from '@playwright/test';
test('t', async ({ page }) => {
  if (Math.random() > 2) await page.evaluate(() => { document.body.onclick = () => {}; });
  else console.log('kept');
});
`;
  const target = scanSource('tests/b.spec.ts', braceless).candidates[0]!;
  const replay = replaceWithNoop(braceless, target);
  assert.deepEqual(verifyNoopEdit('tests/b.spec.ts', braceless, replay, target), { ok: true, problems: [] });
  assert.match(replay, /if \(Math\.random\(\) > 2\) \{ console\.log/);
  const marked = instrument(braceless, [target]);
  assert.equal(verifyInstrumentation('tests/b.spec.ts', braceless, marked, [target]).ok, true);
  assert.match(marked, /if \(Math\.random\(\) > 2\) \{ console\.log\("__pw_audit_hit__:b-1"\); await page\.evaluate\(.*\); \}\n {2}else/);
});

test('the no-op evaluates on the same receiver as the removed statement', () => {
  const renamed = `import { test } from '@playwright/test';
test('t', async ({ page: tab }) => {
  await tab.evaluate(() => { window.flag = true; });
});
`;
  const target = scanSource('tests/r.spec.ts', renamed).candidates[0]!;
  assert.equal(target.receiver, 'tab');
  assert.match(replaceWithNoop(renamed, target), /await tab\.evaluate\(\(\) => undefined\)/);
});
