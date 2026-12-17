import ts from 'typescript';
import type { RouteCall } from './testmodel.ts';

/**
 * Network mocks registered by tests (`page.route`, `context.route`). A registration is eligible
 * for a removal experiment only when it is a directly awaited, standalone statement with a
 * statically known URL and a self-contained `fulfill` handler. Everything else is listed for
 * review with the reason.
 */

export const MOCK_HIT_MARKER = '__pw_audit_mock_hit__';
export const MOCK_NOOP_MARKER = '__pw_audit_mock_noop__';
export const MOCK_SEEN_MARKER = '__pw_audit_mock_seen__';
export const MOCK_BLOCKED_MARKER = '__pw_audit_mock_blocked__';

const SAFE_GLOBALS = new Set([
  'JSON', 'Math', 'Date', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Promise', 'undefined', 'NaN', 'Infinity', 'Buffer',
  'URL', 'URLSearchParams', 'encodeURIComponent', 'decodeURIComponent', 'console', 'Error', 'RegExp', 'Map', 'Set', 'parseInt', 'parseFloat',
]);

export interface Eligibility {
  supported: boolean;
  reason: string;
  origin: string | null;
}

function absoluteOrigin(route: RouteCall): string | null {
  if (route.urlLiteral?.kind !== 'string') return null;
  const value = String(route.urlLiteral.value);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
  try {
    const url = new URL(value.replace(/\*+/g, 'x'));
    return url.origin;
  } catch {
    return null;
  }
}

function freeIdentifiers(handler: ts.ArrowFunction | ts.FunctionExpression): string[] {
  const declared = new Set<string>();
  const used = new Set<string>();
  const declare = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) declared.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) declare(element.name);
  };
  for (const parameter of handler.parameters) declare(parameter.name);
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) declare(node.name);
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) declared.add(node.name.text);
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isName = (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node);
      if (!isName) used.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(handler.body);
  return [...used].filter((name) => !declared.has(name) && !SAFE_GLOBALS.has(name));
}

export function evaluateRoute(route: RouteCall, siblings: RouteCall[], scope: 'test' | 'hook' | 'helper'): Eligibility {
  const origin = absoluteOrigin(route);
  const no = (reason: string): Eligibility => ({ supported: false, reason, origin });
  if (scope !== 'test') return no(`Registered in a ${scope}, so it is shared by several tests; shared routes are listed for review, not replayed.`);
  if (route.method === 'routeFromHAR') return no('HAR replay: responses come from a recorded archive, not a self-contained handler. Not replayed.');
  if (route.method === 'routeWebSocket') return no('WebSocket routes are not replayed.');
  if (!route.standaloneAwaited || !route.statement) return no('The registration is not a directly awaited, standalone statement (it is conditional, chained or not awaited).');
  if (!route.urlLiteral || (route.urlLiteral.kind !== 'string' && route.urlLiteral.kind !== 'regex')) return no(`The URL (${route.urlText}) is not a literal, so the intended request cannot be identified statically.`);
  const handler = route.handler;
  if (!handler || !(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) return no('The handler is not an inline function (a shared or dynamic handler).');
  const param = handler.parameters[0];
  if (!param || !ts.isIdentifier(param.name)) return no('The handler does not name its route parameter.');
  const routeName = param.name.text;
  const body = handler.body.getText();
  if (new RegExp(`\\b${routeName}\\s*\\.\\s*fetch\\s*\\(`).test(body)) return no('Response transform: the handler fetches the real response and rewrites it. Not replayed.');
  if (new RegExp(`\\b${routeName}\\s*\\.\\s*(continue|fallback|abort)\\s*\\(`).test(body)) return no('The handler can pass the request through or abort it; only self-contained fulfill handlers are replayed.');
  if (!new RegExp(`\\b${routeName}\\s*\\.\\s*fulfill\\s*\\(`).test(body)) return no('The handler never calls fulfill.');
  if (/\b(path|har)\s*:/.test(body)) return no('The handler serves a file from disk; only inline responses are replayed.');
  const free = freeIdentifiers(handler);
  if (free.length > 0) return no(`The handler uses outer variables (${free.slice(0, 4).join(', ')}), so it is not self-contained.`);
  if (siblings.some((other) => other !== route && other.receiver === route.receiver && other.method === 'route')) {
    return no('Several route handlers are registered in this test; layered handlers can match the same request, so none of them is replayed alone.');
  }
  return { supported: true, reason: 'Directly awaited route with a literal URL and a self-contained fulfill handler.', origin };
}

function lineBreaks(text: string, eol: string): string {
  return eol.repeat((text.match(/\n/g) ?? []).length);
}

/** Wrap the handler so the instrumented run proves the registration fulfilled a request (method and path). */
export function instrumentMock(source: string, route: RouteCall, id: string): string {
  const handler = route.handler!;
  const start = handler.getStart();
  const end = handler.getEnd();
  const marker = JSON.stringify(`${MOCK_HIT_MARKER}:${id}:`);
  const wrapped = `(async (__pwRoute, ...__pwRest) => { const __pwReq = __pwRoute.request(); console.log(${marker} + JSON.stringify([__pwReq.method(), new URL(__pwReq.url()).pathname])); return (${source.slice(start, end)})(__pwRoute, ...__pwRest); })`;
  return source.slice(0, start) + wrapped + source.slice(end);
}

export interface DisableOptions {
  /** Explicit loopback origins the mocked request may reach (validated by parseMockOrigin). */
  origins: string[];
  /** The mocked request may also reach the runner's own app (PW_AUDIT_PORT): `--mock-origin self`. */
  self: boolean;
}

/**
 * Replace the registration with an observer on the same URL pattern, on one line (line numbers
 * are preserved). Only the mocked request is new traffic, so only it is let through, and only to
 * an allowed origin: it is fetched by Playwright with redirects disabled, a redirect to any other
 * origin is blocked, and the real response is served to the page and logged (method, path,
 * origin, status, content type). Every other request and WebSocket may reach only the runner's
 * app and the allowed origins; anything else is aborted and logged. The OS-level containment
 * blocks everything that is not loopback regardless.
 */
export function disableMock(source: string, route: RouteCall, id: string, options: DisableOptions): string {
  const statement = route.statement!;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const original = source.slice(statement.start, statement.end);
  const pattern = route.urlLiteral!.kind === 'string' ? JSON.stringify(route.urlLiteral!.value) : String(route.urlLiteral!.value);
  const r = route.receiver;
  const tag = JSON.stringify(`:${id}:`);
  const blocked = JSON.stringify(MOCK_BLOCKED_MARKER);
  const seen = JSON.stringify(MOCK_SEEN_MARKER);
  const code = [
    `{ console.log(${JSON.stringify(`${MOCK_NOOP_MARKER}:${id}`)});`,
    'const __pwRunner = [`http://127.0.0.1:${process.env.PW_AUDIT_PORT}`, `http://localhost:${process.env.PW_AUDIT_PORT}`];',
    `const __pwAllowed = ${JSON.stringify(options.origins)}.concat(${options.self ? '__pwRunner' : '[]'});`,
    'const __pwPass = __pwAllowed.concat(__pwRunner);',
    'const __pwOrigin = (url, base) => { try { return new URL(url, base).origin; } catch { return \'\'; } };',
    `const __pwLog = (m, method, url, extra) => { try { const u = new URL(url); console.log(m + ${tag} + JSON.stringify([method, u.pathname, u.origin].concat(extra))); } catch {} };`,
    `await ${r}.route('**/*', (route) => { const req = route.request(); const o = __pwOrigin(req.url()); if (o === 'null' || o === '' || __pwPass.includes(o)) return route.fallback(); __pwLog(${blocked}, req.method(), req.url(), [null, 'blocked']); return route.abort('blockedbyclient'); });`,
    `await ${r}.route(${pattern}, async (route) => { const req = route.request(); if (!__pwAllowed.includes(__pwOrigin(req.url()))) { __pwLog(${blocked}, req.method(), req.url(), [null, 'blocked']); return route.abort('blockedbyclient'); } let res; try { res = await route.fetch({ maxRedirects: 0 }); } catch { __pwLog(${seen}, req.method(), req.url(), [null, 'failed']); return route.abort('connectionfailed'); } const loc = res.headers()['location']; const target = loc ? __pwOrigin(loc, req.url()) : null; if (target && !__pwAllowed.includes(target)) { __pwLog(${blocked}, req.method(), req.url(), [res.status(), 'redirect:' + target]); return route.abort('blockedbyclient'); } __pwLog(${seen}, req.method(), req.url(), [res.status(), (res.headers()['content-type'] || '').split(';')[0] || null]); return route.fulfill({ response: res }); });`,
    `if (typeof ${r}.routeWebSocket === 'function') await ${r}.routeWebSocket(() => true, (ws) => { const u = ws.url(); const o = __pwOrigin(u.replace(/^ws/, 'http')); if (__pwPass.includes(o)) return ws.connectToServer(); __pwLog(${blocked}, 'WEBSOCKET', u.replace(/^ws/, 'http'), [null, 'blocked']); return ws.close(); });`,
    `} /* pw-audit: mock ${id} disabled */`,
  ].join(' ');
  return source.slice(0, statement.start) + code + lineBreaks(original, eol) + source.slice(statement.end);
}

/** A unified diff of the disable edit, for humans. */
export function mockPatch(file: string, source: string, route: RouteCall, id: string): string {
  const lines = source.split(/\r?\n/);
  const first = route.statement!.line - 1;
  const last = route.statement!.endLine - 1;
  const out = [`--- a/${file}`, `+++ b/${file} (mock ${id} disabled)`, `@@ -${first + 1},${last - first + 1} +${first + 1},${last - first + 1} @@`];
  for (let index = first; index <= last; index += 1) out.push(`-${lines[index] ?? ''}`);
  out.push(`+{ /* ${id}: registration removed; matching requests go to the allowed local service and are logged */ }`);
  for (let index = first + 1; index <= last; index += 1) out.push('+');
  return out.join('\n');
}
