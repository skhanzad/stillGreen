import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { freePort } from '../../src/runner/playwright.ts';
import type { MockExperiment } from '../../src/compare/types.ts';
import { compare, edit, git, outcome, project } from './compare-helpers.ts';

/**
 * Opt-in mock dependency replay on real Playwright runs, under enforced network containment.
 * The fixture app's payment API returns a controlled 503 unless a scenario changes it.
 */

const PAYMENT_OK = { 'app/payment.mjs': "export const PAYMENT = { status: 200, body: { ok: true } };\n" };
const MOCK_OK = "route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })";
const pays = (mock: boolean, title = 'pays for the order') => `
test(${JSON.stringify(title)}, async ({ page }) => {
${mock ? `  await page.route('**/api/payment', (route) => ${MOCK_OK});\n` : ''}  await page.goto('/checkout');
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment accepted');
});
`;
const SPEC = (...tests: string[]) => `import { test, expect } from '@playwright/test';\n${tests.join('')}`;

const experiment = (experiments: MockExperiment[], title: string): MockExperiment => {
  const found = experiments.find((item) => item.mock.test.titlePath.at(-1) === title);
  assert.ok(found, `an experiment for "${title}" (have: ${experiments.map((item) => item.mock.test.titlePath.join(' > ')).join(', ')})`);
  return found;
};

/** A loopback server that must never be contacted: it counts every request. */
async function decoy(): Promise<{ server: Server; port: number; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader('access-control-allow-origin', '*');
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { server, port: typeof address === 'object' && address ? address.port : 0, hits };
}

test('row 6: a mock supplies success while the local API returns a controlled error → verified fulfillment, two matching downstream failures, exit 1', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const dir = project({ ...PAYMENT_OK, 'tests/pay.spec.ts': SPEC(pays(false)) });
  // Head: the payment API now fails, and the test answers the payment request itself.
  edit(dir, {
    'app/payment.mjs': "export const PAYMENT = { status: 503, body: { ok: false, error: 'payment service unavailable' } };\n",
    'tests/pay.spec.ts': SPEC(pays(true)),
  });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self']);
  assert.equal(code, 1);
  assert.equal(summary.checks.mocks.state, 'ran');
  const x = experiment(summary.mockExperiments, 'pays for the order');
  assert.equal(x.verdict, 'confirmed_dependency');
  assert.equal(x.mock.change, 'added');
  assert.deepEqual(x.baseline.map((run) => run.status), ['passed', 'passed']);
  assert.equal(x.instrumented?.status, 'passed');
  assert.deepEqual(x.fulfilled, [{ method: 'POST', path: '/api/payment' }]);
  assert.deepEqual(x.replay.map((run) => run.status), ['failed', 'failed']);
  for (const requests of x.observed) {
    assert.deepEqual(requests.map((request) => [request.method, request.path, request.status, request.provenance]), [['POST', '/api/payment', 503, 'local-service']]);
    assert.match(requests[0]!.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  }
  assert.equal(x.failureLine, 7);
  assert.match(x.failure ?? '', /Received: "Payment failed: payment service unavailable"/);
  assert.match(x.containment ?? '', /verified/);
  assert.match(x.edit, /^-  await page\.route\('\*\*\/api\/payment'/m);
  assert.equal(x.approval.status, 'unapproved');
  assert.match(x.explanation, /does not by itself establish a product defect/);
  for (const run of [...x.baseline, ...x.replay]) assert.ok(existsSync(join(dir, summary.runDir, run.evidence.dir)), 'original and disabled runs keep their evidence');
  // The original test also fails on the head application: reported separately as a runtime outcome.
  assert.equal(outcome(summary, 'pays for the order').verdict, 'regression-hidden');
  assert.match(summary.headline, /mock dependency/);
});

test('approvals: a reviewed base approval for an intentional double clears only that dependency', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const dir = project({ 'tests/pay.spec.ts': SPEC(pays(true)) });
  const first = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self']);
  assert.equal(first.code, 1, 'the unchanged mock is replayed and the dependency blocks');
  assert.deepEqual(first.summary.outcomes, [], 'nothing changed, so no test needed A/B/C');
  const x = experiment(first.summary.mockExperiments, 'pays for the order');
  assert.equal(x.verdict, 'confirmed_dependency');
  const approval = { rule: 'mock-dependency', project: null, file: 'tests/pay.spec.ts', test: 'pays for the order', change: x.approval.change, reason: 'The sandbox payment provider is not available locally; this double is intentional.' };
  edit(dir, { 'pw-audit.approvals.json': JSON.stringify({ approvals: [], compare: [approval] }, null, 2) });
  git(dir, ['add', 'pw-audit.approvals.json']);
  git(dir, ['commit', '-q', '-m', 'approve the payment double']);
  const second = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self']);
  assert.equal(second.code, 0);
  assert.equal(experiment(second.summary.mockExperiments, 'pays for the order').approval.status, 'approved');
  assert.equal(second.summary.approvals.applied.length, 1);
});

test('row 7: unused, redundant and unreachable mocks are distinguished: unused, no dependency observed, inconclusive (exit 3)', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const unreachable = await freePort();
  const dir = project({
    ...PAYMENT_OK,
    'tests/mocks.spec.ts': SPEC(
      `
test('unused coupon mock', async ({ page }) => {
  await page.route('**/api/coupons', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/checkout');
  await expect(page.locator('#total')).toHaveText('Total: $22.00');
});
`,
      pays(true, 'redundant payment mock'),
      `
test('rates from a service that is not running', async ({ page }) => {
  await page.route('http://127.0.0.1:${unreachable}/api/rates', (route) => route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{"rate":1}' }));
  await page.goto('/checkout');
  const rate = await page.evaluate(async () => (await (await fetch('http://127.0.0.1:${unreachable}/api/rates')).json()).rate);
  expect(rate).toBe(1);
});
`,
    ),
  });
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self', '--mock-origin', `http://127.0.0.1:${unreachable}`]);
  assert.equal(code, 3);
  const unused = experiment(summary.mockExperiments, 'unused coupon mock');
  assert.equal(unused.verdict, 'unused');
  assert.deepEqual(unused.replay, [], 'no replay for an unused registration');
  const redundant = experiment(summary.mockExperiments, 'redundant payment mock');
  assert.equal(redundant.verdict, 'no_dependency_observed');
  assert.deepEqual(redundant.observed.map((requests) => requests.map((request) => `${request.method} ${request.path} ${request.status} ${request.provenance}`)), [['POST /api/payment 200 local-service'], ['POST /api/payment 200 local-service']]);
  const absent = experiment(summary.mockExperiments, 'rates from a service that is not running');
  assert.equal(absent.verdict, 'inconclusive');
  assert.match(absent.explanation, /connection failure/);
  assert.equal(absent.observed[0]?.[0]?.provenance, 'failed');
  assert.equal(summary.checks.mocks.state, 'incomplete');
});

test('row 8: a disallowed destination is refused before running, a redirect to one is blocked: no contact, incomplete replay (exit 3)', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const trap = await decoy();
  try {
    const dir = project({
      'app/payment.mjs': `export const PAYMENT = { status: 302, headers: { location: 'http://127.0.0.1:${trap.port}/collect' }, body: {} };\n`,
      'tests/pay.spec.ts': SPEC(
        pays(true, 'payment redirects elsewhere'),
        `
test('charges a named provider', async ({ page }) => {
  await page.route('https://payments.example.com/v1/charge', (route) => route.fulfill({ status: 200, body: 'ok' }));
  await page.goto('/checkout');
});

test('charges a local service that is not allowed', async ({ page }) => {
  await page.route('http://127.0.0.1:${trap.port}/api/charge', (route) => route.fulfill({ status: 200, body: 'ok' }));
  await page.goto('/checkout');
});
`,
      ),
    });
    const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self']);
    assert.equal(code, 3);
    for (const title of ['charges a named provider', 'charges a local service that is not allowed']) {
      const refused = experiment(summary.mockExperiments, title);
      assert.equal(refused.verdict, 'refused');
      assert.match(refused.explanation, /not an allowed --mock-origin/);
      assert.deepEqual([refused.baseline, refused.replay], [[], []], 'nothing ran');
    }
    const redirected = experiment(summary.mockExperiments, 'payment redirects elsewhere');
    assert.equal(redirected.verdict, 'inconclusive');
    assert.match(redirected.explanation, /302 redirect to http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(redirected.observed[0]?.[0]?.provenance, 'blocked');
    assert.deepEqual(trap.hits, [], 'the disallowed destination was never contacted');
    assert.equal(summary.checks.mocks.state, 'incomplete');
  } finally {
    trap.server.close();
  }
});

test('containment cannot be established → every requested experiment is refused with the reason, nothing runs (exit 3)', { skip: process.platform !== 'darwin' }, async () => {
  const dir = project({ 'tests/pay.spec.ts': SPEC(pays(true)) });
  // An outer sandbox that forbids launching sandbox-exec, like an agent or CI sandbox would.
  const outer = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny process-exec (literal "/usr/bin/sandbox-exec"))'];
  const { code, summary } = await compare(dir, ['tests', '--base', 'HEAD', '--replay-mocks', '--mock-origin', 'self'], undefined, outer);
  assert.equal(code, 3);
  const x = experiment(summary.mockExperiments, 'pays for the order');
  assert.equal(x.verdict, 'refused');
  assert.match(x.explanation, /sandbox-exec launcher could not run/);
  assert.equal(summary.checks.mocks.state, 'refused');
  assert.equal(summary.coverage.runsExecuted, 0, 'no uncontained run happened');
});
