import ts from 'typescript';
import { playwrightBindings, type ImportBinding } from '../analysis/bindings.ts';
import { parseErrors, parseSource } from '../analysis/modules.ts';
import { bound } from '../util/text.ts';
import { canonical, literalOf, type LiteralValue } from './canonical.ts';

/**
 * A static model of one spec (or helper) file on one side of a change: suites, tests, hooks,
 * modifiers, assertions, network routes, early returns and error handling. Read-only AST work:
 * no project code is executed.
 */

const HOOKS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail']);
const DESCRIBE_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail', 'serial', 'parallel']);
const ROUTE_METHODS = new Set(['route', 'routeFromHAR', 'routeWebSocket']);
const SNIPPET_MAX = 400;

/** Playwright web-first matchers: they return a promise and must be awaited. */
export const ASYNC_MATCHERS = new Set([
  'toBeAttached', 'toBeChecked', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeEnabled', 'toBeFocused', 'toBeHidden',
  'toBeInViewport', 'toBeVisible', 'toContainText', 'toContainClass', 'toHaveAccessibleDescription', 'toHaveAccessibleName',
  'toHaveAccessibleErrorMessage', 'toHaveAttribute', 'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty',
  'toHaveRole', 'toHaveScreenshot', 'toHaveText', 'toHaveValue', 'toHaveValues', 'toHaveTitle', 'toHaveURL', 'toBeOK',
  'toMatchAriaSnapshot', 'toPass',
]);
export const KNOWN_MATCHERS = new Set([
  ...ASYNC_MATCHERS,
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toContainEqual', 'toMatch', 'toMatchObject', 'toHaveLength', 'toHaveProperty',
  'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo', 'toBeTruthy', 'toBeFalsy',
  'toBeNull', 'toBeUndefined', 'toBeDefined', 'toBeNaN', 'toBeInstanceOf', 'toThrow', 'toThrowError', 'toMatchSnapshot',
]);

export interface Located {
  line: number;
  endLine: number;
  start: number;
  end: number;
  snippet: string;
}

export interface Assertion extends Located {
  /** Canonical subject (const aliases resolved); for `await x.count()` the subject is `x`. */
  subject: string;
  subjectKind: 'value' | 'count';
  matcher: string;
  negated: boolean;
  soft: boolean;
  poll: boolean;
  args: string[];
  literal: LiteralValue | null;
  options: string | null;
  awaited: boolean;
  conditional: boolean;
  inTry: boolean;
  step: string | null;
  anchor: string | null;
  canonical: string;
  index: number;
}

export interface RouteCall extends Located {
  method: 'route' | 'routeFromHAR' | 'routeWebSocket';
  receiver: string;
  receiverKind: 'page' | 'context';
  standaloneAwaited: boolean;
  /** The whole `await x.route(...)` statement, when standalone. */
  statement: Located | null;
  urlText: string;
  urlLiteral: LiteralValue | null;
  handler: ts.Expression | null;
  canonical: string;
  node: ts.CallExpression;
}

export interface BodyModifier extends Located {
  kind: 'skip' | 'fixme' | 'fail' | 'slow';
  conditional: boolean;
  canonical: string;
}

export interface EarlyReturn extends Located {
  conditional: boolean;
  assertionsAfter: number;
  canonical: string;
}

export interface CatchSite extends Located {
  form: 'try-catch' | 'promise-catch';
  guardsAssertions: boolean;
  guardsActions: boolean;
  /** The handler rethrows, asserts or otherwise fails: the failure still surfaces. */
  surfaces: boolean;
  canonical: string;
}

export interface FunctionFacts {
  assertions: Assertion[];
  routes: RouteCall[];
  modifiers: BodyModifier[];
  returns: EarlyReturn[];
  catches: CatchSite[];
  helperCalls: Array<{ name: string; import: ImportBinding | null }>;
  actions: number;
}

export interface ModelHook extends Located {
  kind: string;
  suitePath: string[];
  ordinal: number;
  canonical: string;
  facts: FunctionFacts;
}

export interface ModelTest extends Located {
  file: string;
  title: string;
  titlePath: string[];
  suitePath: string[];
  dynamicTitle: boolean;
  inLoop: boolean;
  modifiers: string[];
  suiteModifiers: string[];
  /** Suite-level conditional modifiers (`test.skip(cond)` in a describe body) that apply to this test. */
  suiteConditions: BodyModifier[];
  hookKeys: string[];
  bodyCanonical: string;
  declCanonical: string;
  facts: FunctionFacts;
  column: number;
}

export interface FileModel {
  file: string;
  tests: ModelTest[];
  hooks: ModelHook[];
  /** Top-level functions (declarations and const arrow/function expressions) by name. */
  functions: Map<string, { canonical: string; located: Located; facts: FunctionFacts }>;
  imports: Map<string, ImportBinding>;
  parseErrors: string[];
  hasFocus: boolean;
}

interface Frame {
  titles: string[];
  modifiers: string[];
  dynamic: boolean;
  inLoop: boolean;
  hookKeys: string[];
  conditions: BodyModifier[];
}

type FnNode = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;

export function buildFileModel(file: string, source: string): FileModel {
  const sf = parseSource(file, source);
  const bindings = playwrightBindings(sf);
  const { testNames, expectNames, imports } = bindings;
  const model: FileModel = { file, tests: [], hooks: [], functions: new Map(), imports, parseErrors: parseErrors(sf), hasFocus: false };
  const locate = (node: ts.Node): Located => {
    const start = node.getStart(sf);
    return {
      line: sf.getLineAndCharacterOfPosition(start).line + 1,
      endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
      start,
      end: node.getEnd(),
      snippet: bound(node.getText(sf), SNIPPET_MAX),
    };
  };
  const chainOf = (expression: ts.Expression): string[] => {
    if (ts.isIdentifier(expression)) return [expression.text];
    if (ts.isPropertyAccessExpression(expression)) return [...chainOf(expression.expression), expression.name.text];
    return [];
  };
  /** The body of `test('t', fn)`, `test('t', { tag }, fn)`, `describe('s', fn)`: always the last argument. */
  const lastFunction = (call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | null => {
    const argument = call.arguments[call.arguments.length - 1];
    return argument && (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) ? argument : null;
  };
  const isTestCall = (node: ts.Node): node is ts.CallExpression => {
    if (!ts.isCallExpression(node)) return false;
    const root = chainOf(node.expression)[0];
    return Boolean(root && testNames.has(root));
  };
  const modifierCall = (node: ts.CallExpression): BodyModifier | null => {
    const chain = chainOf(node.expression);
    if (chain.length !== 2 || !testNames.has(chain[0]!) || !['skip', 'fixme', 'fail', 'slow'].includes(chain[1]!)) return null;
    // `test.skip('title', fn)` declares a test; a modifier call has no function body argument.
    if (node.arguments.length >= 2 && lastFunction(node)) return null;
    const first = node.arguments[0];
    const literalTrue = first !== undefined && first.kind === ts.SyntaxKind.TrueKeyword;
    const argConditional = first !== undefined && !literalTrue && !ts.isStringLiteralLike(first);
    return { kind: chain[1] as BodyModifier['kind'], conditional: argConditional, canonical: canonical(node, sf), ...locate(node) };
  };

  // ------------------------------------------------------------ function facts
  const analyzeFunction = (fn: FnNode): FunctionFacts => {
    const facts: FunctionFacts = { assertions: [], routes: [], modifiers: [], returns: [], catches: [], helperCalls: [], actions: 0 };
    const pages = new Set<string>();
    const contexts = new Set<string>();
    const aliases = new Map<string, ts.Expression>();
    const fixtures = fn.parameters[0]?.name;
    if (fixtures && ts.isObjectBindingPattern(fixtures)) {
      for (const element of fixtures.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const key = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text;
        if (key === 'page') pages.add(element.name.text);
        if (key === 'context') contexts.add(element.name.text);
      }
    } else {
      for (const parameter of fn.parameters) {
        if (!ts.isIdentifier(parameter.name)) continue;
        if (/page$/i.test(parameter.name.text)) pages.add(parameter.name.text);
        if (/context$/i.test(parameter.name.text)) contexts.add(parameter.name.text);
      }
    }
    const body = fn.body;
    if (!body) return facts;
    const inner = (node: ts.Node) => node !== fn && (ts.isFunctionLike(node));
    // Pass 1: const aliases and page/context variables.
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)) {
        let init: ts.Expression = node.initializer;
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
        const text = init.getText(sf);
        if (/\.newPage\(\s*\)$/.test(text)) pages.add(node.name.text);
        else if (/\.newContext\(/.test(text)) contexts.add(node.name.text);
        else if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) aliases.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, collect);
    };
    collect(body);

    const ancestorsUntilFn = (node: ts.Node): ts.Node[] => {
      const out: ts.Node[] = [];
      for (let current = node.parent; current && current !== fn; current = current.parent) out.push(current);
      return out;
    };
    const stepTitle = (node: ts.Node): string | null => {
      for (const ancestor of ancestorsUntilFn(node)) {
        if (ts.isCallExpression(ancestor)) {
          const chain = chainOf(ancestor.expression);
          if (chain.length === 2 && testNames.has(chain[0]!) && chain[1] === 'step') {
            const title = literalOf(ancestor.arguments[0]);
            return title?.kind === 'string' ? String(title.value) : canonical(ancestor.arguments[0] ?? ancestor, sf);
          }
        }
      }
      return null;
    };
    const isConditional = (node: ts.Node): boolean => {
      let child: ts.Node = node;
      for (const ancestor of ancestorsUntilFn(node)) {
        if (ts.isIfStatement(ancestor) && child !== ancestor.expression) return true;
        if (ts.isConditionalExpression(ancestor) && child !== ancestor.condition) return true;
        if (ts.isBinaryExpression(ancestor) && child === ancestor.right &&
          [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(ancestor.operatorToken.kind)) return true;
        if (ts.isIterationStatement(ancestor, false) || ts.isCaseClause(ancestor) || ts.isDefaultClause(ancestor) || ts.isCatchClause(ancestor)) return true;
        if (ts.isFunctionLike(ancestor) && !isStepCallback(ancestor) && !isToPassCallback(ancestor)) return true; // callbacks (forEach) run 0..n times
        child = ancestor;
      }
      return false;
    };
    const isStepCallback = (node: ts.Node): boolean => {
      const call = node.parent;
      if (!call || !ts.isCallExpression(call)) return false;
      const chain = chainOf(call.expression);
      return chain.length === 2 && testNames.has(chain[0]!) && chain[1] === 'step';
    };
    const isToPassCallback = (node: ts.Node): boolean => {
      const call = node.parent;
      return Boolean(call && ts.isCallExpression(call) && call.arguments[0] === node && expectRoot(call));
    };
    const expectRoot = (call: ts.CallExpression): { soft: boolean; poll: boolean } | null => {
      const callee = call.expression;
      if (ts.isIdentifier(callee) && expectNames.has(callee.text)) return { soft: false, poll: false };
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && expectNames.has(callee.expression.text)) {
        if (callee.name.text === 'soft') return { soft: true, poll: false };
        if (callee.name.text === 'poll') return { soft: false, poll: true };
      }
      return null;
    };
    const isAwaited = (call: ts.Node): boolean => {
      let node: ts.Node = call;
      while (node.parent && ts.isParenthesizedExpression(node.parent)) node = node.parent;
      const parent = node.parent;
      if (!parent) return false;
      if (ts.isAwaitExpression(parent) || ts.isReturnStatement(parent)) return true;
      if (ts.isArrowFunction(parent) && parent.body === node) return true;
      if (ts.isArrayLiteralExpression(parent)) return true; // Promise.all([...])
      if (ts.isPropertyAccessExpression(parent)) return isAwaited(parent.parent ?? parent); // .catch(...) chains
      if (ts.isCallExpression(parent)) return isAwaited(parent);
      return false;
    };
    let lastAction: string | null = null;

    // Pass 2: assertions, routes, modifiers, catches, helper calls (source order).
    const visit = (node: ts.Node) => {
      if (inner(node) && !isStepCallback(node) && !isToPassCallback(node) && !ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return;
      if (ts.isCallExpression(node)) {
        const parsed = parseExpect(node);
        if (parsed) {
          facts.assertions.push(parsed);
        } else {
          const modifier = modifierCall(node);
          if (modifier) {
            facts.modifiers.push({ ...modifier, conditional: modifier.conditional || isConditional(node) });
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text;
            const receiver = node.expression.expression;
            const receiverName = ts.isIdentifier(receiver) ? receiver.text : null;
            if (ROUTE_METHODS.has(method) && receiverName && (pages.has(receiverName) || contexts.has(receiverName))) {
              facts.routes.push(routeCall(node, method as RouteCall['method'], receiverName, pages.has(receiverName) ? 'page' : 'context'));
            }
            if (method === 'catch') {
              const site = promiseCatch(node);
              if (site) facts.catches.push(site);
            }
          } else if (ts.isIdentifier(node.expression) && !expectNames.has(node.expression.text) && !testNames.has(node.expression.text)) {
            const name = node.expression.text;
            if (model.functions.has(name) || imports.has(name) || isTopLevelFunction(name)) {
              facts.helperCalls.push({ name, import: imports.get(name) ?? null });
            }
          }
          if (isAwaited(node) && !parsed) {
            facts.actions += 1;
            lastAction = bound(canonical(node, sf), 160);
          }
        }
      }
      if (ts.isTryStatement(node) && node.catchClause) facts.catches.push(tryCatch(node));
      if (ts.isReturnStatement(node)) {
        const located = locate(node);
        facts.returns.push({ ...located, conditional: isConditional(node) || ancestorsUntilFn(node).some((a) => ts.isTryStatement(a)), assertionsAfter: 0, canonical: canonical(node, sf) });
      }
      ts.forEachChild(node, visit);
    };

    const parseExpect = (call: ts.CallExpression): Assertion | null => {
      const callee = call.expression;
      if (!ts.isPropertyAccessExpression(callee)) return null;
      const matcher = callee.name.text;
      let object: ts.Expression = callee.expression;
      let negated = false;
      while (ts.isPropertyAccessExpression(object) && ['not', 'resolves', 'rejects'].includes(object.name.text)) {
        if (object.name.text === 'not') negated = !negated;
        object = object.expression;
      }
      if (!ts.isCallExpression(object)) return null;
      const root = expectRoot(object);
      if (!root) return null;
      let subjectNode = object.arguments[0];
      let subjectKind: Assertion['subjectKind'] = 'value';
      let unwrapped = subjectNode;
      while (unwrapped && (ts.isAwaitExpression(unwrapped) || ts.isParenthesizedExpression(unwrapped))) unwrapped = unwrapped.expression;
      if (unwrapped && ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression) &&
        unwrapped.expression.name.text === 'count' && unwrapped.arguments.length === 0) {
        subjectNode = unwrapped.expression.expression;
        subjectKind = 'count';
      }
      if (matcher === 'toHaveCount') subjectKind = 'count';
      const statement = enclosingStatement(call);
      const located = locate(statement ?? call);
      const args = [...call.arguments];
      const optionsNode = args.find((arg, index) => index > 0 && ts.isObjectLiteralExpression(arg)) ??
        (args.length === 1 && ts.isObjectLiteralExpression(args[0]!) && ASYNC_MATCHERS.has(matcher) && !['toHaveScreenshot', 'toMatchAriaSnapshot'].includes(matcher) ? args[0] : undefined);
      return {
        ...located,
        subject: subjectNode ? canonical(subjectNode, sf, aliases) : '',
        subjectKind,
        matcher,
        negated,
        soft: root.soft,
        poll: root.poll,
        args: args.filter((arg) => arg !== optionsNode).map((arg) => canonical(arg, sf, aliases)),
        literal: literalOf(args[0] === optionsNode ? undefined : args[0]),
        options: optionsNode ? canonical(optionsNode, sf, aliases) : null,
        awaited: isAwaited(call),
        conditional: isConditional(call),
        inTry: ancestorsUntilFn(call).some((ancestor) => ts.isTryStatement(ancestor) || ts.isBlock(ancestor) && ts.isTryStatement(ancestor.parent) && ancestor.parent.tryBlock === ancestor),
        step: stepTitle(call),
        anchor: lastAction,
        canonical: canonical(call, sf, aliases),
        index: facts.assertions.length,
      };
    };
    const enclosingStatement = (node: ts.Node): ts.Node | null => {
      for (let current: ts.Node | undefined = node.parent; current && current !== fn; current = current.parent) {
        if (ts.isExpressionStatement(current) || ts.isReturnStatement(current)) return current;
        if (ts.isBlock(current) || ts.isFunctionLike(current)) return null;
      }
      return null;
    };
    const routeCall = (node: ts.CallExpression, method: RouteCall['method'], receiver: string, receiverKind: RouteCall['receiverKind']): RouteCall => {
      let outer: ts.Node = node;
      while (outer.parent && ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
      let statement: ts.Node | null = null;
      if (outer.parent && ts.isAwaitExpression(outer.parent)) {
        let awaited: ts.Node = outer.parent;
        while (awaited.parent && ts.isParenthesizedExpression(awaited.parent)) awaited = awaited.parent;
        if (awaited.parent && ts.isExpressionStatement(awaited.parent)) statement = awaited.parent;
      }
      const url = node.arguments[0];
      return {
        ...locate(statement ?? node),
        method,
        receiver,
        receiverKind,
        standaloneAwaited: statement !== null && !isConditional(node),
        statement: statement ? locate(statement) : null,
        urlText: url ? url.getText(sf) : '',
        urlLiteral: literalOf(url),
        handler: node.arguments[1] ?? null,
        canonical: canonical(node, sf, aliases),
        node,
      };
    };
    const surfacesFailure = (handler: ts.Node): boolean => {
      let surfaces = false;
      const scan = (node: ts.Node) => {
        if (ts.isThrowStatement(node)) surfaces = true;
        if (ts.isCallExpression(node)) {
          if (parseExpect(node)) surfaces = true;
          const chain = chainOf(node.expression);
          if (chain.length === 2 && testNames.has(chain[0]!) && ['fail', 'skip', 'fixme'].includes(chain[1]!)) surfaces = true;
          if (chain.join('.') === 'process.exit' || chain[0] === 'fail' || chain.join('.') === 'Promise.reject') surfaces = true;
        }
        ts.forEachChild(node, scan);
      };
      scan(handler);
      return surfaces;
    };
    const containsAssertion = (node: ts.Node): boolean => {
      let found = false;
      const scan = (current: ts.Node) => {
        if (found) return;
        if (ts.isCallExpression(current) && parseExpect(current)) found = true;
        ts.forEachChild(current, scan);
      };
      scan(node);
      return found;
    };
    const containsAction = (node: ts.Node): boolean => {
      let found = false;
      const scan = (current: ts.Node) => {
        if (found) return;
        if (ts.isAwaitExpression(current)) found = true;
        ts.forEachChild(current, scan);
      };
      scan(node);
      return found;
    };
    const tryCatch = (node: ts.TryStatement): CatchSite => ({
      ...locate(node),
      form: 'try-catch',
      guardsAssertions: containsAssertion(node.tryBlock),
      guardsActions: containsAction(node.tryBlock),
      surfaces: surfacesFailure(node.catchClause!.block),
      canonical: canonical(node, sf),
    });
    const promiseCatch = (node: ts.CallExpression): CatchSite | null => {
      const target = (node.expression as ts.PropertyAccessExpression).expression;
      const handler = node.arguments[0];
      if (!handler) return null;
      const guardsAssertions = containsAssertion(target);
      const guardsActions = ts.isCallExpression(target);
      if (!guardsAssertions && !guardsActions) return null;
      const surfaces = ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) ? surfacesFailure(handler.body) : true;
      const statement = enclosingStatement(node);
      return { ...locate(statement ?? node), form: 'promise-catch', guardsAssertions, guardsActions, surfaces, canonical: canonical(statement ?? node, sf) };
    };

    visit(body);
    for (const ret of facts.returns) ret.assertionsAfter = facts.assertions.filter((assertion) => assertion.start > ret.end).length;
    // A return inside a nested callback (forEach) is not an early exit of the test.
    facts.returns = facts.returns.filter((ret) => !nestedInCallback(ret.start));
    return facts;

    function nestedInCallback(position: number): boolean {
      let node: ts.Node | undefined = findNodeAt(body!, position);
      for (; node && node !== fn; node = node.parent) {
        if (node !== fn && ts.isFunctionLike(node) && !isStepCallback(node)) return true;
      }
      return false;
    }
  };

  const isTopLevelFunction = (name: string): boolean => sf.statements.some((statement) =>
    (ts.isFunctionDeclaration(statement) && statement.name?.text === name) ||
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) =>
      ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer &&
      (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)))));

  // Top-level helper functions (used for helper-change tracing).
  for (const statement of sf.statements) {
    const register = (name: string, fn: FnNode, node: ts.Node) => {
      model.functions.set(name, { canonical: canonical(node, sf), located: locate(node), facts: analyzeFunction(fn) });
    };
    const target = ts.isExportAssignment(statement) ? null : statement;
    if (target && ts.isFunctionDeclaration(target) && target.name && target.body) register(target.name.text, target, target);
    if (target && ts.isVariableStatement(target)) {
      for (const declaration of target.declarationList.declarations) {
        const init = declaration.initializer;
        if (ts.isIdentifier(declaration.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          register(declaration.name.text, init, declaration);
        }
      }
    }
  }

  // ------------------------------------------------------------ suites and tests
  const hookOrdinals = new Map<string, number>();
  const walk = (node: ts.Node, frame: Frame): void => {
    if (isTestCall(node)) {
      const chain = chainOf(node.expression);
      const rest = chain.slice(1);
      const fn = lastFunction(node);
      if (rest[0] === 'describe' && fn) {
        const mods = rest.slice(1).filter((mod) => DESCRIBE_MODIFIERS.has(mod));
        if (mods.includes('only')) model.hasFocus = true;
        const titleNode = node.arguments[0];
        const literal = titleNode && ts.isStringLiteralLike(titleNode) ? titleNode.text : null;
        const titled = titleNode && !ts.isArrowFunction(titleNode) && !ts.isFunctionExpression(titleNode);
        const next: Frame = {
          titles: titled ? [...frame.titles, literal ?? titleNode.getText(sf)] : frame.titles,
          modifiers: [...frame.modifiers, ...mods],
          dynamic: frame.dynamic || Boolean(titled && literal === null),
          inLoop: frame.inLoop,
          hookKeys: [...frame.hookKeys],
          conditions: [...frame.conditions],
        };
        // Hooks and suite-level modifiers first, so every test in the suite sees them.
        for (const statement of blockStatements(fn)) {
          const expression = ts.isExpressionStatement(statement) ? statement.expression : null;
          if (!expression || !ts.isCallExpression(expression)) continue;
          const condition = modifierCall(expression);
          if (condition) next.conditions.push({ ...condition, conditional: condition.conditional || expression.arguments.length > 0 });
          const hookChain = chainOf(expression.expression);
          if (hookChain.length === 2 && testNames.has(hookChain[0]!) && HOOKS.has(hookChain[1]!)) {
            const hookFn = lastFunction(expression);
            if (!hookFn) continue;
            const base = `${next.titles.join(' > ')}#${hookChain[1]}`;
            const ordinal = (hookOrdinals.get(base) ?? 0) + 1;
            hookOrdinals.set(base, ordinal);
            const hook: ModelHook = { kind: hookChain[1]!, suitePath: next.titles, ordinal, canonical: canonical(hookFn.body, sf), facts: analyzeFunction(hookFn), ...locate(expression) };
            model.hooks.push(hook);
            next.hookKeys.push(`${base}#${ordinal}`);
          }
        }
        ts.forEachChild(fn.body, (child) => walk(child, next));
        return;
      }
      if (rest.length === 1 && HOOKS.has(rest[0]!) && fn) {
        // Top-level hooks (outside any describe) apply to every test in the file.
        if (frame.titles.length === 0 && !frame.inLoop) {
          const base = `#${rest[0]}`;
          if (!model.hooks.some((hook) => hook.start === node.getStart(sf))) {
            const ordinal = (hookOrdinals.get(base) ?? 0) + 1;
            hookOrdinals.set(base, ordinal);
            model.hooks.push({ kind: rest[0]!, suitePath: [], ordinal, canonical: canonical(fn.body, sf), facts: analyzeFunction(fn), ...locate(node) });
            topLevelHookKeys.push(`${base}#${ordinal}`);
          }
        }
        return;
      }
      const isTest = (rest.length === 0 || (rest.length === 1 && TEST_MODIFIERS.has(rest[0]!))) && fn && node.arguments.length >= 2;
      if (isTest && fn) {
        const titleNode = node.arguments[0]!;
        const literal = ts.isStringLiteralLike(titleNode) ? titleNode.text : null;
        const title = literal ?? titleNode.getText(sf);
        const modifiers = rest.filter((mod) => TEST_MODIFIERS.has(mod));
        if (modifiers.includes('only')) model.hasFocus = true;
        const located = locate(node);
        model.tests.push({
          ...located,
          column: sf.getLineAndCharacterOfPosition(node.getStart(sf)).character + 1,
          file,
          title,
          titlePath: [...frame.titles, title],
          suitePath: frame.titles,
          dynamicTitle: frame.dynamic || literal === null || frame.inLoop,
          inLoop: frame.inLoop,
          modifiers,
          suiteModifiers: frame.modifiers,
          suiteConditions: frame.conditions,
          hookKeys: frame.hookKeys,
          bodyCanonical: canonical(fn.body, sf),
          declCanonical: canonical(node, sf),
          facts: analyzeFunction(fn),
        });
        return;
      }
    }
    const loop = ts.isIterationStatement(node, false) ||
      ((ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && !isTestCall(node.parent ?? node));
    ts.forEachChild(node, (child) => walk(child, loop ? { ...frame, inLoop: true } : frame));
  };
  const topLevelHookKeys: string[] = [];
  // Collect top-level hooks first so that tests declared before them still see them.
  for (const statement of sf.statements) {
    if (ts.isExpressionStatement(statement) && isTestCall(statement.expression)) {
      const chain = chainOf(statement.expression.expression);
      if (chain.length === 2 && HOOKS.has(chain[1]!)) walk(statement.expression, { titles: [], modifiers: [], dynamic: false, inLoop: false, hookKeys: [], conditions: [] });
    }
  }
  const topConditions: BodyModifier[] = [];
  for (const statement of sf.statements) {
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
      const condition = modifierCall(statement.expression);
      if (condition) topConditions.push({ ...condition, conditional: condition.conditional || statement.expression.arguments.length > 0 });
    }
  }
  walk(sf, { titles: [], modifiers: [], dynamic: false, inLoop: false, hookKeys: topLevelHookKeys, conditions: topConditions });
  return model;
}

function blockStatements(fn: ts.ArrowFunction | ts.FunctionExpression): readonly ts.Statement[] {
  return fn.body && ts.isBlock(fn.body) ? fn.body.statements : [];
}

function findNodeAt(root: ts.Node, position: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (position >= node.getStart() && position < node.getEnd()) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(root);
  return found;
}

/** `file::Suite > test` — identity used for matching and approvals. */
export function testKey(test: Pick<ModelTest, 'file' | 'titlePath'>): string {
  return `${test.file}::${test.titlePath.join(' > ')}`;
}

export function focused(test: ModelTest): boolean {
  return test.modifiers.includes('only') || test.suiteModifiers.includes('only');
}
