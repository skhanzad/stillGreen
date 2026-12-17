import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Candidate, IgnoredItem, ReviewItem, ScanResult, SourceLocation, TestRef } from '../types.ts';
import { analyzeBrowserFunction, primaryKind } from './browser-effects.ts';
import {
  EVALUATE_METHODS, findDeclaration, findPatchSignals, loadModule, parseErrors, parseSource,
  resolveRelativeModule, type PatchSignal,
} from './modules.ts';
import { bound, sha256, slug } from '../util/text.ts';

const PLAYWRIGHT_MODULE = /^(@playwright\/(test|experimental-ct-[a-z0-9-]+)|playwright\/test)$/;
const HOOKS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail']);
const FORCE_ACTIONS = new Set(['click', 'dblclick', 'check', 'uncheck', 'setChecked', 'tap', 'fill', 'hover', 'selectOption', 'dragTo', 'clear', 'press', 'selectText']);
const NETWORK_MOCKS = new Set(['route', 'routeFromHAR', 'routeWebSocket']);
const SNIPPET_MAX = 600;

type FunctionNode = ts.ArrowFunction | ts.FunctionExpression;
type Usage = 'standalone-awaited' | 'consumed' | 'not-awaited';

interface Scope {
  pages: Set<string>;
  contexts: Set<string>;
  test: TestRef | null;
  inHook: boolean;
}

export function normalizeStatement(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function fingerprintStatement(text: string): string {
  return sha256(normalizeStatement(text)).slice(0, 16);
}

/** Scan a spec file on disk. Never executes project code: TypeScript AST only. */
export function scanFile(projectRoot: string, relFile: string, idBase?: string): ScanResult {
  const absFile = resolve(projectRoot, relFile);
  return scanSource(relFile, readFileSync(absFile, 'utf8'), { projectRoot, absFile }, idBase);
}

/**
 * Readable, collision-free ID prefixes: `dropdown` for tests/dropdown.spec.ts, plus a short path
 * hash only when two selected files would otherwise share a prefix (a/checkout.spec.ts, b/checkout.spec.ts).
 */
export function idBases(files: readonly string[]): Map<string, string> {
  const plain = new Map(files.map((file) => [file, slug(basename(file))]));
  const counts = new Map<string, number>();
  for (const base of plain.values()) counts.set(base, (counts.get(base) ?? 0) + 1);
  return new Map(files.map((file) => {
    const base = plain.get(file)!;
    return [file, (counts.get(base) ?? 0) > 1 ? `${base}-${sha256(file).slice(0, 6)}` : base];
  }));
}

export function scanSource(file: string, source: string, origin?: { projectRoot: string; absFile: string }, idBase?: string): ScanResult {
  const sourceFile = parseSource(file, source);
  const result: ScanResult = { file, tests: [], candidates: [], reviewItems: [], ignored: [], parseErrors: parseErrors(sourceFile) };
  const base = idBase ?? slug(basename(file));
  const testNames = new Set<string>();
  const expectNames = new Set<string>();
  const imports = new Map<string, { specifier: string; imported: string }>();

  const locate = (node: ts.Node): SourceLocation => {
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
    return { line: start.line + 1, column: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1 };
  };
  const snippetOf = (node: ts.Node) => bound(node.getText(sourceFile), SNIPPET_MAX);
  const review = (node: ts.Node, kind: ReviewItem['kind'], category: ReviewItem['category'], reason: string, scope: Scope | null) => {
    const location = locate(node);
    if (result.reviewItems.some((item) => item.location.line === location.line && item.kind === kind)) return;
    result.reviewItems.push({
      id: `${base}-review-${result.reviewItems.length + 1}`, file, kind, category, location,
      snippet: snippetOf(node), reason, test: scope?.test?.title ?? null, testLine: scope?.test?.line ?? null,
    });
  };
  const ignore = (node: ts.Node, reason: string) => {
    result.ignored.push({ file, location: locate(node), snippet: snippetOf(node), reason });
  };
  const describeSignals = (signals: PatchSignal[]) =>
    signals.slice(0, 3).map((signal) => `${signal.file}:${signal.line} (${signal.signal})`).join('; ');

  // 1. Bindings: `test`/`expect` imported from Playwright, local fixture modules, and `.extend()` results.
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.name) imports.set(clause.name.text, { specifier, imported: 'default' });
    // `import test from '@playwright/test'`: the default export is `test`.
    if (clause?.name && PLAYWRIGHT_MODULE.test(specifier)) testNames.add(clause.name.text);
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) imports.set(named.name.text, { specifier, imported: '*' });
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const local = element.name.text;
      imports.set(local, { specifier, imported });
      if (PLAYWRIGHT_MODULE.test(specifier)) {
        if (imported === 'test') testNames.add(local);
        if (imported === 'expect') expectNames.add(local);
      } else if (imported === 'test') {
        // A local or aliased fixture module (`./fixtures`, `@/fixtures`): still a Playwright test function.
        testNames.add(local);
        inspectFixtureModule(specifier, element);
      } else if (imported === 'expect') {
        expectNames.add(local);
      }
    }
  }
  // CommonJS: `const { test, expect } = require('@playwright/test')` (Playwright's JavaScript template).
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const init = declaration.initializer;
      if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== 'require') continue;
      const specifierNode = init.arguments[0];
      if (!specifierNode || !ts.isStringLiteralLike(specifierNode)) continue;
      const specifier = specifierNode.text;
      if (!ts.isObjectBindingPattern(declaration.name)) continue;
      for (const element of declaration.name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const imported = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text;
        imports.set(element.name.text, { specifier, imported });
        if (imported === 'test') {
          testNames.add(element.name.text);
          if (!PLAYWRIGHT_MODULE.test(specifier)) inspectFixtureModule(specifier, element);
        }
        if (imported === 'expect') expectNames.add(element.name.text);
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (!ts.isIdentifier(declaration.name) || testNames.has(declaration.name.text) || !init) continue;
        if (ts.isIdentifier(init) && testNames.has(init.text)) {
          testNames.add(declaration.name.text); // `const it = test`
          changed = true;
          continue;
        }
        if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === 'extend' && ts.isIdentifier(init.expression.expression) &&
          testNames.has(init.expression.expression.text)) {
          testNames.add(declaration.name.text);
          inspectFixtureNode(init, sourceFile, file, declaration);
          changed = true;
        }
      }
    }
  }

  function inspectFixtureNode(node: ts.Node, sf: ts.SourceFile, relFile: string, at: ts.Node) {
    const signals = findPatchSignals(node, sf, relFile);
    if (signals.length > 0) {
      review(at, 'custom-fixture', 'unsupported',
        `Custom fixtures inject code into the page: ${describeSignals(signals)}. Fixture patches are not replayed in this version.`, null);
    } else {
      review(at, 'custom-fixture', 'review', 'Custom fixtures are in use. No page patches were found in them statically.', null);
    }
  }

  function inspectFixtureModule(specifier: string, at: ts.Node) {
    const target = origin ? resolveRelativeModule(origin.projectRoot, origin.absFile, specifier) : null;
    if (!origin || !target) {
      review(at, 'custom-fixture', 'review', `test is imported from ${specifier}, which could not be analyzed (only relative imports are followed). Its fixtures may patch the page.`, null);
      return;
    }
    const loaded = loadModule(origin.projectRoot, target);
    inspectFixtureNode(loaded.sourceFile, loaded.sourceFile, loaded.relFile, at);
  }

  // 2. Walk describe/test/hook structure.
  const titleOf = (node: ts.Expression | undefined): string => {
    if (!node) return '<untitled>';
    if (ts.isStringLiteralLike(node)) return node.text;
    return node.getText(sourceFile);
  };
  const lastFunction = (call: ts.CallExpression): FunctionNode | null => {
    for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
      const argument = call.arguments[index];
      if (argument && (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))) return argument;
    }
    return null;
  };
  const chainOf = (expression: ts.Expression): string[] => {
    if (ts.isIdentifier(expression)) return [expression.text];
    if (ts.isPropertyAccessExpression(expression)) return [...chainOf(expression.expression), expression.name.text];
    return [];
  };

  const walkSuite = (node: ts.Node, titlePath: string[]): void => {
    if (ts.isCallExpression(node)) {
      const chain = chainOf(node.expression);
      const root = chain[0];
      if (root && testNames.has(root)) {
        const fn = lastFunction(node);
        const rest = chain.slice(1);
        if (rest[0] === 'describe' && fn) {
          const title = ts.isStringLiteralLike(node.arguments[0] ?? node) ? titleOf(node.arguments[0]) : '';
          walkSuite(fn.body, title ? [...titlePath, title] : titlePath);
          return;
        }
        if (rest.length > 0 && HOOKS.has(rest[0] ?? '') && fn) {
          analyzeBody(fn, { pages: new Set(), contexts: new Set(), test: null, inHook: true });
          return;
        }
        const isTest = rest.length === 0 || (rest.length === 1 && TEST_MODIFIERS.has(rest[0] ?? ''));
        if (isTest && fn && node.arguments.length >= 2) {
          const location = locate(node);
          const title = titleOf(node.arguments[0]);
          const ref: TestRef = { title, titlePath: [...titlePath, title], line: location.line, column: location.column };
          result.tests.push(ref);
          analyzeBody(fn, { pages: new Set(), contexts: new Set(), test: ref, inHook: false });
          return;
        }
      }
    }
    ts.forEachChild(node, (child) => walkSuite(child, titlePath));
  };

  // 3. Analyze a test or hook body.
  function analyzeBody(fn: FunctionNode, scope: Scope) {
    const fixtures = fn.parameters[0]?.name;
    if (fixtures && ts.isObjectBindingPattern(fixtures)) {
      for (const element of fixtures.elements) {
        const key = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text
          : ts.isIdentifier(element.name) ? element.name.text : null;
        if (!ts.isIdentifier(element.name)) continue;
        if (key === 'page') scope.pages.add(element.name.text);
        if (key === 'context') scope.contexts.add(element.name.text);
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const text = node.initializer.getText(sourceFile);
        if (/\.newPage\(\s*\)\s*$/.test(text)) scope.pages.add(node.name.text);
        if (/\.newContext\(/.test(text)) scope.contexts.add(node.name.text);
      }
      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && classifyCall(node, scope)) return;
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
  }

  const usageOf = (call: ts.CallExpression): { usage: Usage; statement: ts.Node | null } => {
    let node: ts.Node = call;
    while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
    if (ts.isAwaitExpression(node.parent)) {
      let awaited: ts.Node = node.parent;
      while (ts.isParenthesizedExpression(awaited.parent)) awaited = awaited.parent;
      return ts.isExpressionStatement(awaited.parent)
        ? { usage: 'standalone-awaited', statement: awaited.parent }
        : { usage: 'consumed', statement: null };
    }
    if (ts.isExpressionStatement(node.parent) || ts.isVoidExpression(node.parent)) return { usage: 'not-awaited', statement: null };
    return { usage: 'consumed', statement: null };
  };

  /** Returns true when the call was handled and its arguments must not be walked as test code. */
  function classifyCall(call: ts.CallExpression | ts.NewExpression, scope: Scope): boolean {
    const callee = call.expression;
    const args = call.arguments ?? ts.factory.createNodeArray<ts.Expression>();
    if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      const receiver = callee.expression;
      const onPage = ts.isIdentifier(receiver) && scope.pages.has(receiver.text);
      const onContext = ts.isIdentifier(receiver) && scope.contexts.has(receiver.text);
      if (EVALUATE_METHODS.has(method)) {
        handleEvaluate(call, method, onPage, scope);
        return true;
      }
      if (NETWORK_MOCKS.has(method) && (onPage || onContext)) {
        review(call, 'network-mock', 'review', 'Network mock: an intentional test double is likely. It is listed for review and never replayed.', scope);
        return true;
      }
      if (method === 'addInitScript' && (onPage || onContext)) {
        const effects = analyzeBrowserFunction(args[0], sourceFile);
        if (effects.writes.length > 0) {
          review(call, 'init-script', 'unsupported', `Init script patches the page before app scripts run (${effects.writes.map((w) => w.signal).join(', ')}). Init scripts are not replayed in this version.`, scope);
        } else {
          review(call, 'init-script', 'review', 'Init script runs before page scripts and can patch the app. Not replayed in this version.', scope);
        }
        return true;
      }
      if ((method === 'addScriptTag' || method === 'addStyleTag') && onPage) {
        review(call, 'script-tag', 'review', `${method} injects code or styles into the page. Not replayed in this version.`, scope);
        return true;
      }
      if ((method === 'exposeFunction' || method === 'exposeBinding') && (onPage || onContext)) {
        review(call, 'exposed-binding', 'review', `${method} gives the page a Node-side function. Not replayed in this version.`, scope);
        return true;
      }
      if (method === 'dispatchEvent' && !onPage) {
        review(call, 'forced-action', 'review', 'dispatchEvent fires a synthetic event and skips actionability checks.', scope);
        return true;
      }
      if (FORCE_ACTIONS.has(method) && args.some(hasForceTrue)) {
        review(call, 'forced-action', 'review', `${method}({ force: true }) skips actionability checks, which can hide an unusable control.`, scope);
        return true;
      }
    }
    const isPageName = (node: ts.Node) => ts.isIdentifier(node) && (scope.pages.has(node.text) || scope.contexts.has(node.text));
    const passesPage = args.some((arg) => isPageName(arg) || (ts.isObjectLiteralExpression(arg) && arg.properties.some((property) =>
      (ts.isShorthandPropertyAssignment(property) && isPageName(property.name)) ||
      (ts.isPropertyAssignment(property) && isPageName(property.initializer)))));
    if (!passesPage) return false;
    const chain = chainOf(callee);
    const root = chain[0];
    if (root && (expectNames.has(root) || testNames.has(root) || scope.pages.has(root) || scope.contexts.has(root) || root === 'Promise')) return false;
    handleHelper(call, chain, scope);
    return false;
  }

  function handleEvaluate(call: ts.CallExpression, method: string, onPage: boolean, scope: Scope) {
    const fnArg = method === '$eval' || method === '$$eval' ? call.arguments[1] : call.arguments[0];
    const effects = analyzeBrowserFunction(fnArg, sourceFile);
    const writes = effects.writes.map((write) => write.signal);
    const { usage, statement } = usageOf(call);
    const where = scope.inHook ? 'hook' : 'test';
    if (scope.inHook) {
      if (writes.length > 0 || effects.unknownCalls.length > 0 || effects.opaque) {
        review(call, 'hook-evaluate', 'unsupported', `${method} in a ${where} hook may patch every test in scope (${writes.join(', ') || 'unknown effects'}). Hook patches are not replayed in this version.`, scope);
      } else ignore(call, 'Read-only evaluate in a hook.');
      return;
    }
    if (!(onPage && method === 'evaluate')) {
      if (writes.length > 0) {
        review(call, 'other-evaluate', 'unsupported', `${method} writes to the page (${writes.join(', ')}). Only standalone page.evaluate statements are replayed in this version.`, scope);
      } else if (effects.unknownCalls.length > 0 || effects.opaque) {
        review(call, 'other-evaluate', 'review', `${method} with effects that cannot be determined statically (${effects.unknownCalls.join(', ') || 'non-literal function'}).`, scope);
      } else ignore(call, `Read-only ${method}.`);
      return;
    }
    if (usage === 'standalone-awaited' && statement && scope.test) {
      const kind = primaryKind(effects);
      if (kind) {
        const text = statement.getText(sourceFile);
        const candidate: Candidate = {
          id: `${base}-${result.candidates.length + 1}`, file, kind, location: locate(statement),
          start: statement.getStart(sourceFile), end: statement.getEnd(), snippet: bound(text, SNIPPET_MAX),
          fingerprint: fingerprintStatement(text), signals: writes, test: scope.test,
          receiver: (call.expression as ts.PropertyAccessExpression).expression.getText(sourceFile),
        };
        result.candidates.push(candidate);
      } else if (effects.unknownCalls.length > 0 || effects.opaque) {
        review(call, 'ambiguous-evaluate', 'unsupported',
          `page.evaluate has effects that cannot be determined statically (${effects.unknownCalls.join(', ') || 'non-literal function'}). Not replayed.`, scope);
      } else ignore(statement, 'Read-only page.evaluate: no page writes detected.');
      return;
    }
    if (usage === 'consumed') {
      if (writes.length > 0) {
        review(call, 'value-producing-evaluate', 'unsupported', `The result of page.evaluate is used, so it is never rewritten, but the function writes to the page (${writes.join(', ')}).`, scope);
      } else if (effects.unknownCalls.length > 0 || effects.opaque) {
        review(call, 'value-producing-evaluate', 'review', `The result of page.evaluate is used. ${effects.opaque ? 'Its function is not a literal, so its effects are unknown.' : `Unknown calls: ${effects.unknownCalls.join(', ')}.`}`, scope);
      } else ignore(call, 'Read-only page.evaluate whose value is used.');
      return;
    }
    if (writes.length > 0 || effects.unknownCalls.length > 0 || effects.opaque) {
      review(call, 'non-awaited-evaluate', 'unsupported', 'page.evaluate is not awaited, so its timing is undefined. Not replayed.', scope);
    } else ignore(call, 'Read-only page.evaluate (not awaited).');
  }

  function handleHelper(call: ts.CallExpression | ts.NewExpression, chain: string[], scope: Scope) {
    const name = chain[0];
    const label = chain.join('.') || call.expression.getText(sourceFile);
    let declaration: { node: ts.Node; sf: ts.SourceFile; relFile: string } | null = null;
    if (name) {
      const local = findDeclaration(sourceFile, name);
      if (local) declaration = { node: local, sf: sourceFile, relFile: file };
      const imported = imports.get(name);
      if (!declaration && imported && origin) {
        const target = resolveRelativeModule(origin.projectRoot, origin.absFile, imported.specifier);
        if (target) {
          const loaded = loadModule(origin.projectRoot, target);
          const node = imported.imported === '*' ? loaded.sourceFile : findDeclaration(loaded.sourceFile, imported.imported);
          declaration = { node: node ?? loaded.sourceFile, sf: loaded.sourceFile, relFile: loaded.relFile };
        }
      }
    }
    if (!declaration) {
      review(call, 'helper-indirection', 'review', `${label}() receives the page but could not be analyzed (not a local or relative import).`, scope);
      return;
    }
    const signals = findPatchSignals(declaration.node, declaration.sf, declaration.relFile);
    if (signals.length > 0) {
      review(call, 'helper-indirection', 'unsupported',
        `${label}() receives the page and patches it: ${describeSignals(signals)}. Patches inside helpers are not replayed in this version.`, scope);
    } else {
      ignore(call, `${label}() receives the page. No page patches were found in it statically.`);
    }
  }

  walkSuite(sourceFile, []);
  return result;
}

/**
 * Lines inside the test declared at `testLine` that hold an awaited user action or an assertion.
 * A confirmed dependency must fail at one of these, downstream of the removed statement.
 */
export function actionLines(file: string, source: string, testLine: number): Set<number> {
  const sourceFile = parseSource(file, source);
  const lines = new Set<number>();
  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const collect = (node: ts.Node) => {
    if (ts.isAwaitExpression(node)) lines.add(lineOf(node));
    if (ts.isCallExpression(node)) {
      let root: ts.Expression = node.expression;
      while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
      if (ts.isIdentifier(root) && /^expect$/i.test(root.text)) lines.add(lineOf(node));
    }
    ts.forEachChild(node, collect);
  };
  const find = (node: ts.Node) => {
    if (ts.isCallExpression(node) && lineOf(node) === testLine) {
      const fn = [...node.arguments].reverse().find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
      if (fn) {
        collect(fn);
        return;
      }
    }
    ts.forEachChild(node, find);
  };
  find(sourceFile);
  return lines;
}

function hasForceTrue(node: ts.Expression): boolean {
  return ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
    ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'force' &&
    property.initializer.kind === ts.SyntaxKind.TrueKeyword);
}
