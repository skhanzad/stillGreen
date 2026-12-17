import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { establishContainment } from '../../src/compare/containment.ts';
import { disableMock, evaluateRoute, instrumentMock, MOCK_NOOP_MARKER } from '../../src/compare/mocks.ts';
import { decideMock, type MockEvidence, type ReplayEvidence } from '../../src/compare/mockverdict.ts';
import { parseMockOrigin } from '../../src/compare/origins.ts';
import { buildFileModel } from '../../src/compare/testmodel.ts';
import type { MockRegistration, ObservedRequest } from '../../src/compare/types.ts';
import type { ObservedRun } from '../../src/compare/verdicts.ts';
import { writeWrapperConfig } from '../../src/runner/playwright.ts';
import type { AttemptStatus } from '../../src/types.ts';

const FILE = 'tests/pay.spec.ts';
const FULFILL = "route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })";

function routesOf(body: string, prelude = '') {
  const source = `import { test, expect } from '@playwright/test';\n${prelude}\ntest('pays', async ({ page }) => {\n${body}\n});\n`;
  const model = buildFileModel(FILE, source);
  return { source, routes: model.tests[0]!.facts.routes };
}

test('eligibility: only directly awaited, literal, self-contained fulfill handlers are replayed; every other form says why', () => {
  const supported = routesOf(`  await page.route('**/api/payment', (route) => ${FULFILL});`).routes;
  assert.equal(evaluateRoute(supported[0]!, supported, 'test').supported, true);
  const cases: Array<[string, RegExp, string?]> = [
    [`  await page.routeFromHAR('tests/payment.har');`, /HAR/],
    [`  await page.route('**/api/payment', async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ok: true } }); });`, /Response transform/],
    [`  await page.route('**/api/payment', (route) => route.fulfill({ json: reply }));`, /outer variables \(reply\)/, 'const reply = { ok: true };'],
    [`  page.route('**/api/payment', (route) => ${FULFILL});`, /not a directly awaited/],
    [`  await page.route(paymentUrl, (route) => ${FULFILL});`, /not a literal/, "const paymentUrl = '**/api/payment';"],
    [`  await page.route('**/api/payment', (route) => route.continue());`, /pass the request through/],
    [`  await page.route('**/api/payment', handler);`, /not an inline function/, 'const handler = () => {};'],
    [`  await page.route('**/api/a', (route) => ${FULFILL});\n  await page.route('**/api/b', (route) => ${FULFILL});`, /layered handlers/],
  ];
  for (const [body, reason, prelude] of cases) {
    const { routes } = routesOf(body, prelude);
    const result = evaluateRoute(routes[0]!, routes, 'test');
    assert.equal(result.supported, false, body);
    assert.match(result.reason, reason, body);
  }
  assert.match(evaluateRoute(supported[0]!, supported, 'hook').reason, /shared by several tests/);
});

test('mock origins: only "self" or explicit loopback origins with a port, nothing else', () => {
  assert.equal(parseMockOrigin('self'), 'self');
  assert.equal(parseMockOrigin('http://127.0.0.1:4173'), 'http://127.0.0.1:4173');
  assert.equal(parseMockOrigin('http://localhost:8080/'), 'http://localhost:8080');
  for (const bad of ['https://api.stripe.com', 'http://10.0.0.5:80', 'http://127.0.0.1', 'http://user:pw@127.0.0.1:4173', 'http://127.0.0.1:4173/api', 'file:///etc/passwd', 'ws://127.0.0.1:4173', 'nonsense']) {
    assert.throws(() => parseMockOrigin(bad), /--mock-origin/, bad);
  }
});

test('instrument and disable edits keep every line number; the disabled form fetches without redirects and guards other traffic', () => {
  const body = `  await page.route('**/api/payment', (route) =>\n    ${FULFILL});\n  await page.goto('/checkout');`;
  const { source, routes } = routesOf(body);
  const route = routes[0]!;
  const instrumented = instrumentMock(source, route, 'm-0123456789');
  assert.equal(instrumented.split('\n').length, source.split('\n').length);
  assert.match(instrumented, /__pw_audit_mock_hit__:m-0123456789:/);
  const disabled = disableMock(source, route, 'm-0123456789', { origins: ['http://127.0.0.1:4173'], self: false });
  const lines = disabled.split('\n');
  assert.equal(lines.length, source.split('\n').length, 'line count preserved');
  assert.equal(lines.findIndex((line) => line.includes("page.goto('/checkout')")), source.split('\n').findIndex((line) => line.includes("page.goto('/checkout')")));
  const edited = lines.find((line) => line.includes(MOCK_NOOP_MARKER))!;
  assert.match(edited, /route\.fetch\(\{ maxRedirects: 0 \}\)/);
  assert.match(edited, /redirect:/);
  assert.match(edited, /routeWebSocket/);
  assert.match(edited, /const __pwAllowed = \["http:\/\/127\.0\.0\.1:4173"\]\.concat\(\[\]\)/, 'the runner origin is not a mock destination unless "self" is given');
  assert.doesNotMatch(edited, /route\.fulfill\(\{ status: 200/, 'the original handler is gone');
  const withSelf = disableMock(source, route, 'm-0123456789', { origins: [], self: true });
  assert.match(withSelf, /const __pwAllowed = \[\]\.concat\(__pwRunner\)/);
});

test('wrapper config: mock runs block service workers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-audit-wrap-'));
  try {
    const wrapper = writeWrapperConfig(dir, 'playwright.config.ts', join(dir, 'r.json'), join(dir, 'out'), { serviceWorkers: 'block' });
    const text = readFileSync(join(dir, wrapper), 'utf8');
    assert.match(text, /"serviceWorkers": "block"/);
    const plain = readFileSync(join(dir, writeWrapperConfig(dir, 'playwright.config.ts', join(dir, 'r.json'), join(dir, 'out'))), 'utf8');
    assert.doesNotMatch(plain, /serviceWorkers/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('containment: loopback works and outbound connections are refused at once under the launcher', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
  const result = await establishContainment();
  if (!result.ok) {
    // Already inside a sandbox that forbids nesting: refusal is the correct, explained outcome.
    assert.match(result.reason, /launcher|loopback|deny|available/);
    return;
  }
  const probe = "const net = require('node:net'); const s = net.connect({ host: '192.0.2.1', port: 80 }); s.on('error', (e) => { console.log(e.code); process.exit(0); }); s.on('connect', () => { console.log('CONNECTED'); process.exit(0); }); setTimeout(() => { console.log('TIMEOUT'); process.exit(0); }, 3000);";
  const [command, ...args] = [...result.containment.prefix, process.execPath, '-e', probe];
  const out = spawnSync(command!, args, { encoding: 'utf8' });
  assert.match(out.stdout.trim(), /^(EPERM|EACCES|ENETUNREACH|EHOSTUNREACH)$/);
  assert.match(result.containment.description, /verified/);
});

// ---------------------------------------------------------------- the dependency decision

const MOCK: MockRegistration = {
  id: 'm-0123456789', test: { file: FILE, titlePath: ['pays'], line: 3, project: 'chromium' },
  span: { file: FILE, line: 4, endLine: 4, snippet: `await page.route('**/api/payment', (route) => ${FULFILL});` },
  receiver: 'page', method: 'route', url: "'**/api/payment'", origin: null, change: 'added', eligibility: 'supported', reason: '',
};
const FAILURE = 'Error: expect(locator).toHaveText(expected) failed\n\nExpected: "Payment accepted"\nReceived: "Payment failed: payment service unavailable"\n';

function obs(status: AttemptStatus, message: string | null = null, line = 7): ObservedRun {
  return {
    expectedStatus: 'passed',
    run: {
      variant: 'B', attempt: 1, status, durationMs: 5, failure: message ? { message, line, column: 3, inTestFile: true } : null, infraError: null,
      evidence: { dir: 'x', log: 'x/l', video: null, trace: null, screenshot: null }, timeline: [], reusedFrom: null,
    },
  };
}
const served = (status = 503): ObservedRequest => ({ method: 'POST', path: '/api/payment', origin: 'http://127.0.0.1:5000', status, provenance: 'local-service', contentType: 'application/json', note: null });
const replay = (run: ObservedRun, requests: ObservedRequest[] = [served()], reached = true): ReplayEvidence => ({ observed: run, reached, requests });
const evidence = (overrides: Partial<MockEvidence> = {}): MockEvidence => ({
  mock: MOCK,
  baseline: [obs('passed'), obs('passed')],
  instrumented: { observed: obs('passed'), hits: [{ method: 'POST', path: '/api/payment' }] },
  replays: [replay(obs('failed', FAILURE)), replay(obs('failed', FAILURE))],
  ...overrides,
});

test('decision: verified fulfillment and two matching downstream failures from a served local response → confirmed dependency', () => {
  const decision = decideMock(evidence());
  assert.equal(decision.verdict, 'confirmed_dependency');
  assert.equal(decision.failureLine, 7);
  assert.match(decision.explanation, /answered 503 \(application\/json\)/);
  assert.match(decision.explanation, /does not by itself establish a product defect/);
});

test('decision: unused, redundant and unreachable are distinct results', () => {
  assert.equal(decideMock(evidence({ instrumented: { observed: obs('passed'), hits: [] } })).verdict, 'unused');
  const redundant = decideMock(evidence({ replays: [replay(obs('passed'), [served(200)]), replay(obs('passed'), [served(200)])] }));
  assert.equal(redundant.verdict, 'no_dependency_observed');
  const failed: ObservedRequest = { ...served(), status: null, provenance: 'failed', contentType: null, note: 'no response (connection failure)' };
  const unreachable = decideMock(evidence({ replays: [replay(obs('failed', FAILURE), [failed]), replay(obs('failed', FAILURE), [failed])] }));
  assert.equal(unreachable.verdict, 'inconclusive');
  assert.match(unreachable.explanation, /connection failure/);
});

test('decision: blocked destinations, redirects, unmatched requests, flaky replays and failing baselines are inconclusive, never confirmed', () => {
  const redirect: ObservedRequest = { ...served(302), provenance: 'blocked', note: 'redirect to http://127.0.0.1:9' };
  const blocked = decideMock(evidence({ replays: [replay(obs('failed', FAILURE), [redirect]), replay(obs('failed', FAILURE), [redirect])] }));
  assert.equal(blocked.verdict, 'inconclusive');
  assert.match(blocked.explanation, /302 redirect to http:\/\/127\.0\.0\.1:9/);
  assert.match(blocked.explanation, /nothing else was contacted/);
  const unmatched = decideMock(evidence({ replays: [replay(obs('failed', FAILURE), []), replay(obs('failed', FAILURE), [])] }));
  assert.match(unmatched.explanation, /never reached the local service/);
  const flaky = decideMock(evidence({ replays: [replay(obs('failed', FAILURE)), replay(obs('passed'))] }));
  assert.equal(flaky.verdict, 'inconclusive');
  assert.match(flaky.explanation, /Flaky/);
  const notReached = decideMock(evidence({ replays: [replay(obs('failed', FAILURE), [], false), replay(obs('failed', FAILURE))] }));
  assert.match(notReached.explanation, /stopped before reaching the disabled registration/);
  const baseline = decideMock(evidence({ baseline: [obs('passed'), obs('failed', FAILURE)] }));
  assert.equal(baseline.verdict, 'inconclusive');
  assert.match(baseline.explanation, /did not pass twice/);
  assert.equal(decideMock(evidence({ replays: [replay(obs('failed', FAILURE))] })).verdict, 'inconclusive');
  assert.equal(decideMock(evidence({ replays: [replay(obs('skipped')), replay(obs('skipped'))] })).verdict, 'inconclusive');
});
