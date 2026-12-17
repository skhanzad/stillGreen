import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { idBases, scanSource } from '../../src/analysis/scanner.ts';

const header = `import { test, expect } from '@playwright/test';\n`;
const demo = readFileSync(fileURLToPath(new URL('../../examples/checkout-demo/tests/dropdown.spec.ts', import.meta.url)), 'utf8');

test('demo: finds the injected click handler at line 14 inside the test at line 6', () => {
  const result = scanSource('tests/dropdown.spec.ts', demo);
  assert.equal(result.parseErrors.length, 0);
  assert.equal(result.tests.length, 1);
  assert.equal(result.tests[0]?.line, 6);
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0]!;
  assert.equal(candidate.id, 'dropdown-1');
  assert.equal(candidate.kind, 'injected-event-handler');
  assert.equal(candidate.location.line, 14);
  assert.equal(candidate.location.endLine, 17);
  assert.equal(candidate.test.title, 'checkout opens dropdown');
  assert.ok(candidate.signals.includes('addEventListener("click")'));
  assert.match(candidate.fingerprint, /^[0-9a-f]{16}$/);
});

test('read-only evaluate calls are ignored, never candidates', () => {
  const source = `${header}
test('reads', async ({ page }) => {
  await page.evaluate(() => document.title);
  const width = await page.evaluate(() => window.innerWidth);
  await page.evaluate(() => { const el = document.querySelector('#x'); return el?.getBoundingClientRect(); });
  expect(width).toBeGreaterThan(0);
});`;
  const result = scanSource('reads.spec.ts', source);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.reviewItems.length, 0);
  assert.equal(result.ignored.length, 3);
});

test('value-producing writes are surfaced as unsupported and never rewritten', () => {
  const source = `${header}
test('consumed', async ({ page }) => {
  const ok = await page.evaluate(() => { document.body.innerHTML = '<p>hi</p>'; return true; });
  expect(ok).toBe(true);
});`;
  const result = scanSource('consumed.spec.ts', source);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.reviewItems[0]?.kind, 'value-producing-evaluate');
  assert.equal(result.reviewItems[0]?.category, 'unsupported');
});

test('network mocks, opaque init scripts and forced clicks are review items, not accusations', () => {
  const source = `${header}
test('doubles', async ({ page, context }) => {
  await page.route('**/api/**', (route) => route.fulfill({ json: [] }));
  await context.addInitScript({ path: 'fixtures/clock.js' });
  await page.getByRole('button').click({ force: true });
});`;
  const result = scanSource('doubles.spec.ts', source);
  assert.equal(result.candidates.length, 0);
  assert.deepEqual(result.reviewItems.map((item) => item.kind), ['network-mock', 'init-script', 'forced-action']);
  assert.ok(result.reviewItems.every((item) => item.category === 'review'));
  assert.ok(result.reviewItems.every((item) => item.testLine === 3));
});

test('an init script that writes to the page is an unsupported coverage gap', () => {
  const source = `${header}
test('init', async ({ context }) => {
  await context.addInitScript(() => { window.localStorage.setItem('flag', '1'); });
});`;
  const item = scanSource('init.spec.ts', source).reviewItems[0];
  assert.equal(item?.kind, 'init-script');
  assert.equal(item?.category, 'unsupported');
});

test('renamed page fixture, describe blocks, steps and modifiers are understood', () => {
  const source = `import { test as it } from '@playwright/test';
it.describe('checkout', () => {
  it.only('patched', async ({ page: tab }) => {
    await it.step('open', async () => {
      await tab.evaluate(() => { window.openMenu = () => true; });
    });
  });
});`;
  const result = scanSource('renamed.spec.ts', source);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.kind, 'function-override');
  assert.deepEqual(result.candidates[0]?.test.titlePath, ['checkout', 'patched']);
});

test('non-awaited and hook evaluates are unsupported; ambiguous calls are unsupported', () => {
  const source = `${header}
test.beforeEach(async ({ page }) => { await page.evaluate(() => { document.body.dataset.x = '1'; }); });
test('t', async ({ page }) => {
  page.evaluate(() => { document.body.hidden = true; });
  await page.evaluate(() => window.app.reset());
});`;
  const result = scanSource('mixed.spec.ts', source);
  assert.equal(result.candidates.length, 0);
  assert.deepEqual(result.reviewItems.map((item) => [item.kind, item.category]), [
    ['hook-evaluate', 'unsupported'],
    ['non-awaited-evaluate', 'unsupported'],
    ['ambiguous-evaluate', 'unsupported'],
  ]);
});

test('same-file helper that patches the page is unsupported, not a candidate', () => {
  const source = `${header}
async function forceOpen(page) { await page.evaluate(() => { document.querySelector('#menu').hidden = false; }); }
test('helper', async ({ page }) => {
  await forceOpen(page);
});`;
  const result = scanSource('helper.spec.ts', source);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.reviewItems[0]?.kind, 'helper-indirection');
  assert.equal(result.reviewItems[0]?.category, 'unsupported');
});

test('string evaluate bodies are analyzed and kinds are prioritized', () => {
  const source = `${header}
test('strings', async ({ page }) => {
  await page.evaluate("document.querySelector('#go').click()");
  await page.evaluate(() => { document.body.classList.add('ready'); });
});`;
  const result = scanSource('strings.spec.ts', source);
  assert.deepEqual(result.candidates.map((c) => c.kind), ['synthetic-event', 'dom-mutation']);
  assert.deepEqual(result.candidates.map((c) => c.id), ['strings-1', 'strings-2']);
});

test('files without Playwright bindings have no tests', () => {
  const result = scanSource('plain.ts', `export const x = 1;\nawait page.evaluate(() => { document.body.innerHTML = ''; });`);
  assert.equal(result.tests.length, 0);
  assert.equal(result.candidates.length, 0);
});

test('CommonJS require, default imports, aliases and aliased fixture modules declare tests', () => {
  const sources = {
    'cjs.spec.js': `const { test, expect } = require('@playwright/test');\ntest('a', async ({ page }) => {\n  await page.evaluate(() => { document.body.onclick = () => {}; });\n});`,
    'default.spec.ts': `import test from '@playwright/test';\ntest('a', async ({ page }) => {\n  await page.evaluate(() => { document.body.onclick = () => {}; });\n});`,
    'alias.spec.ts': `${header}\nconst it = test;\nit('a', async ({ page }) => {\n  await page.evaluate(() => { document.body.onclick = () => {}; });\n});`,
    'paths.spec.ts': `import { test } from '@/fixtures';\ntest('a', async ({ page }) => {\n  await page.evaluate(() => { document.body.onclick = () => {}; });\n});`,
  };
  for (const [file, source] of Object.entries(sources)) {
    const result = scanSource(file, source);
    assert.equal(result.tests.length, 1, file);
    assert.equal(result.candidates.length, 1, file);
  }
  const aliased = scanSource('paths.spec.ts', sources['paths.spec.ts']);
  assert.equal(aliased.reviewItems[0]?.kind, 'custom-fixture');
});

test('in-place mutation of app state is a write; fresh and local values are not', () => {
  const source = `${header}
test('m', async ({ page }) => {
  await page.evaluate(() => window.cart.items.push({ sku: 'x' }));
  await page.evaluate(() => Array.from(document.querySelectorAll('li')).sort().length);
  await page.evaluate(() => { const rows = [...document.querySelectorAll('tr')]; rows.reverse(); return rows.length; });
  await page.evaluate(() => Object.freeze(window.featureFlags));
  await page.evaluate(() => document.title.replace('a', 'b'));
});`;
  const result = scanSource('m.spec.ts', source);
  assert.deepEqual(result.candidates.map((candidate) => [candidate.location.line, candidate.kind]), [[4, 'state-mutation'], [7, 'function-override']]);
  assert.equal(result.ignored.length, 3);
});

test('opaque functions are never treated as read-only', () => {
  const source = `${header}
const patch = () => { document.body.hidden = true; };
test('o', async ({ page }) => {
  const value = await page.evaluate(patch);
  void page.evaluate(patch);
});`;
  const result = scanSource('o.spec.ts', source);
  assert.deepEqual(result.reviewItems.map((item) => [item.kind, item.category]), [['value-producing-evaluate', 'review'], ['non-awaited-evaluate', 'unsupported']]);
  assert.equal(result.ignored.length, 0);
});

test('helpers that receive the page inside an object are inspected', () => {
  const source = `${header}
async function openMenu({ page }) { await page.evaluate(() => { document.querySelector('#menu').hidden = false; }); }
test('h', async ({ page }) => {
  await openMenu({ page });
});`;
  const item = scanSource('h.spec.ts', source).reviewItems[0];
  assert.equal(item?.kind, 'helper-indirection');
  assert.equal(item?.category, 'unsupported');
});

test('ID prefixes stay readable and only get a path hash on collision', () => {
  const bases = idBases(['a/checkout.spec.ts', 'b/checkout.spec.ts', 'tests/dropdown.spec.ts']);
  assert.equal(bases.get('tests/dropdown.spec.ts'), 'dropdown');
  assert.match(bases.get('a/checkout.spec.ts')!, /^checkout-[0-9a-f]{6}$/);
  assert.notEqual(bases.get('a/checkout.spec.ts'), bases.get('b/checkout.spec.ts'));
});
