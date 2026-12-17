import ts from 'typescript';
import type { CandidateKind } from '../types.ts';

/**
 * Static analysis of a function (or source string) that Playwright ships to the browser,
 * e.g. the argument of `page.evaluate(...)`. Decides whether it writes to the page.
 * This is a heuristic: anything it cannot prove read-only and cannot prove writing is "ambiguous".
 */
export interface BrowserEffects {
  /** Concrete page writes found, e.g. `addEventListener("click")`. */
  writes: Array<{ kind: CandidateKind; signal: string }>;
  /** Calls whose effect is unknown, e.g. `window.app.reset()`. */
  unknownCalls: string[];
  /** The argument was not a literal function or string (e.g. a variable). */
  opaque: boolean;
}

const KIND_PRIORITY: CandidateKind[] = [
  'injected-event-handler',
  'function-override',
  'dom-mutation',
  'state-mutation',
  'synthetic-event',
];

export function primaryKind(effects: BrowserEffects): CandidateKind | null {
  for (const kind of KIND_PRIORITY) {
    if (effects.writes.some((write) => write.kind === kind)) return kind;
  }
  return null;
}

const GLOBAL_ROOTS = new Set(['window', 'globalThis', 'self', 'top', 'parent', 'frames']);
const DOM_PROPERTIES = new Set([
  'innerHTML', 'outerHTML', 'textContent', 'innerText', 'outerText', 'hidden', 'className', 'id',
  'value', 'checked', 'selected', 'disabled', 'readOnly', 'required', 'src', 'href', 'title',
  'open', 'nodeValue', 'data', 'placeholder', 'tabIndex', 'contentEditable', 'scrollTop',
  'scrollLeft', 'selectedIndex', 'indeterminate', 'files', 'type', 'name', 'action', 'method',
]);
const DOM_METHODS = new Set([
  'setAttribute', 'removeAttribute', 'toggleAttribute', 'setAttributeNS', 'removeAttributeNS',
  'append', 'appendChild', 'prepend', 'insertBefore', 'replaceChildren', 'replaceWith', 'replaceChild',
  'remove', 'removeChild', 'insertAdjacentHTML', 'insertAdjacentElement', 'insertAdjacentText',
  'after', 'before', 'setProperty', 'removeProperty', 'setCustomValidity', 'showModal', 'show',
  'close', 'reset', 'setSelectionRange', 'setRangeText', 'write', 'writeln', 'execCommand',
  'attachShadow', 'showPopover', 'hidePopover', 'togglePopover', 'requestFullscreen',
]);
const CLASSLIST_METHODS = new Set(['add', 'remove', 'toggle', 'replace']);
const SYNTHETIC_METHODS = new Set([
  'click', 'dispatchEvent', 'focus', 'blur', 'submit', 'requestSubmit', 'select',
  'scrollTo', 'scrollBy', 'scroll', 'scrollIntoView', 'play', 'pause',
]);
const STATE_METHODS = new Set(['setItem', 'removeItem', 'clear', 'pushState', 'replaceState', 'assign', 'reload']);
const OVERRIDE_CALLS = new Set(['defineProperty', 'defineProperties', 'setPrototypeOf', 'assign', 'define', 'freeze', 'seal', 'preventExtensions']);
/** In-place mutators: on app state (`window.cart.items.push(x)`) they are page writes. */
const MUTATOR_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
const READ_METHODS = new Set([
  'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'getElementsByTagName',
  'getElementsByName', 'closest', 'matches', 'contains', 'getAttribute', 'hasAttribute', 'getAttributeNames',
  'getBoundingClientRect', 'getClientRects', 'getComputedStyle', 'checkVisibility', 'getPropertyValue',
  'item', 'entries', 'keys', 'values', 'forEach', 'map', 'filter', 'find', 'findIndex', 'some', 'every',
  'reduce', 'includes', 'indexOf', 'lastIndexOf', 'slice', 'join', 'split', 'trim', 'toLowerCase',
  'toUpperCase', 'startsWith', 'endsWith', 'replace', 'replaceAll', 'match', 'matchAll', 'test',
  'toString', 'toFixed', 'stringify', 'parse', 'from', 'isArray', 'now', 'log', 'info', 'warn', 'error',
  'debug', 'getItem', 'key', 'checkValidity', 'reportValidity',
  'concat', 'flat', 'flatMap', 'at', 'toSorted', 'toReversed', 'toSpliced', 'with', 'then', 'catch', 'finally', 'resolve', 'all',
  'race', 'allSettled', 'setTimeout', 'requestAnimationFrame', 'requestIdleCallback', 'round',
  'floor', 'ceil', 'abs', 'max', 'min', 'random', 'getSelection', 'elementFromPoint', 'elementsFromPoint',
  'animate', 'getAnimations', 'hasOwnProperty', 'fromEntries', 'getOwnPropertyNames', 'isFrozen', 'get', 'has',
]);
const READ_GLOBAL_CALLS = new Set([
  'Number', 'String', 'Boolean', 'Array', 'Object', 'JSON', 'Math', 'Date', 'Promise', 'Set', 'Map',
  'parseInt', 'parseFloat', 'isNaN', 'encodeURIComponent', 'decodeURIComponent', 'getComputedStyle',
  'setTimeout', 'requestAnimationFrame', 'structuredClone', 'Event', 'CustomEvent', 'MouseEvent',
  'KeyboardEvent', 'InputEvent', 'FocusEvent', 'PointerEvent', 'Error', 'RegExp', 'URL', 'URLSearchParams',
]);

function propertyName(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

function rootIdentifier(node: ts.Expression): string | null {
  let current: ts.Expression = node;
  for (;;) {
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = current.expression;
    } else if (ts.isCallExpression(current) || ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ts.isAsExpression(current) || ts.isTypeAssertionExpression(current)) {
      current = current.expression;
    } else {
      break;
    }
  }
  if (ts.isIdentifier(current)) return current.text;
  if (current.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  return null;
}

function chainText(node: ts.Node, sourceFile: ts.SourceFile): string {
  return node.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 80);
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function isFunctionLike(node: ts.Node): boolean {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);
}

/** Collect names declared inside the browser function, and which hold plain local data. */
function collectLocals(root: ts.Node): { declared: Set<string>; pureData: Set<string> } {
  const declared = new Set<string>();
  const pureData = new Set<string>();
  const addBinding = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) declared.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) addBinding(element.name);
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) {
      addBinding(node.name);
      const init = node.initializer;
      if (ts.isIdentifier(node.name) && init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init) ||
        ts.isNewExpression(init) && ts.isIdentifier(init.expression) && ['Map', 'Set', 'Array', 'Object', 'URL', 'URLSearchParams', 'Date', 'RegExp', 'WeakMap', 'WeakSet'].includes(init.expression.text))) {
        pureData.add(node.name.text);
      }
    } else if (ts.isParameter(node)) {
      addBinding(node.name);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      declared.add(node.name.text);
    } else if (ts.isClassDeclaration(node) && node.name) {
      declared.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return { declared, pureData };
}

export function analyzeBrowserFunction(arg: ts.Expression | undefined, sourceFile: ts.SourceFile): BrowserEffects {
  if (!arg) return { writes: [], unknownCalls: [], opaque: true };
  if (ts.isStringLiteralLike(arg)) {
    const inner = ts.createSourceFile('evaluate-string.js', arg.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    return analyzeBody(inner, inner);
  }
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return analyzeBody(arg, sourceFile);
  return { writes: [], unknownCalls: [], opaque: true };
}

function analyzeBody(root: ts.Node, sourceFile: ts.SourceFile): BrowserEffects {
  const { declared, pureData } = collectLocals(root);
  const writes: BrowserEffects['writes'] = [];
  const unknownCalls: string[] = [];
  const add = (kind: CandidateKind, signal: string) => {
    if (!writes.some((write) => write.signal === signal)) writes.push({ kind, signal });
  };

  const classifyWriteTarget = (target: ts.Expression, value: ts.Expression | null) => {
    if (ts.isIdentifier(target)) {
      if (!declared.has(target.text)) add('state-mutation', `global ${target.text} =`);
      return;
    }
    const root = rootIdentifier(target);
    if (root && pureData.has(root)) return; // mutating a local object literal is not a page effect
    const name = propertyName(target) ?? '';
    const text = chainText(target, sourceFile);
    const assignsFunction = value !== null && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
    if (/^on[a-z]+$/.test(name)) add('injected-event-handler', `${text} = handler`);
    else if (assignsFunction) add('function-override', `${text} = function`);
    else if (text.includes('.style.') || text.endsWith('.style') || DOM_PROPERTIES.has(name)) add('dom-mutation', `${text} =`);
    else if (name === 'cookie' || name === 'href' || name === 'hash') add('state-mutation', `${text} =`);
    else if (root !== null && GLOBAL_ROOTS.has(root)) add('state-mutation', `${text} =`);
    else add('dom-mutation', `${text} =`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
      classifyWriteTarget(node.left, node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : null);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      classifyWriteTarget(node.operand, null);
    } else if (ts.isDeleteExpression(node)) {
      classifyWriteTarget(node.expression, null);
    } else if (ts.isCallExpression(node)) {
      classifyCall(node);
    }
    ts.forEachChild(node, visit);
  };

  const classifyCall = (call: ts.CallExpression) => {
    const callee = call.expression;
    const text = chainText(callee, sourceFile);
    if (ts.isIdentifier(callee)) {
      // Locally declared helpers are walked as part of the body; known globals are pure.
      if (!declared.has(callee.text) && !READ_GLOBAL_CALLS.has(callee.text)) unknownCalls.push(`${callee.text}()`);
      return;
    }
    if (isFunctionLike(callee) || ts.isParenthesizedExpression(callee)) return; // IIFE: body is walked anyway
    const name = propertyName(callee);
    if (!name) return;
    const owner = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee.expression : null;
    const ownerName = owner ? propertyName(owner) : null;
    const root = rootIdentifier(callee);
    // DOM method names only count on DOM-looking receivers: document, a local (element), `this`,
    // or a direct window method (window.scrollTo). `window.app.reset()` is an app call: unknown effect.
    const depth = text.split('.').length - 1;
    const domReceiver = root === 'document' || root === 'this' || (root !== null && declared.has(root)) ||
      (root !== null && GLOBAL_ROOTS.has(root) && (depth <= 1 || text.includes('.document.')));
    if (name === 'addEventListener') {
      const eventArg = call.arguments[0];
      const event = eventArg && ts.isStringLiteralLike(eventArg) ? eventArg.text : '?';
      add('injected-event-handler', `addEventListener("${event}")`);
    } else if (ownerName === 'classList' && CLASSLIST_METHODS.has(name)) {
      add('dom-mutation', `${text}()`);
    } else if (root && pureData.has(root)) {
      return;
    } else if (DOM_METHODS.has(name) && domReceiver) {
      add('dom-mutation', `${text}()`);
    } else if (SYNTHETIC_METHODS.has(name) && domReceiver) {
      add('synthetic-event', `${text}()`);
    } else if ((root === 'Object' || root === 'Reflect' || root === 'customElements') && OVERRIDE_CALLS.has(name)) {
      if (name === 'assign' || name === 'freeze' || name === 'seal' || name === 'preventExtensions') {
        const firstArg = call.arguments[0];
        const target = firstArg ? rootIdentifier(firstArg) : null;
        if (firstArg && ts.isObjectLiteralExpression(firstArg)) return;
        if (target && pureData.has(target)) return;
      }
      add('function-override', `${text}()`);
    } else if (STATE_METHODS.has(name) && root !== null && /^(localStorage|sessionStorage|history|location|window|document)$/.test(root)) {
      add('state-mutation', `${text}()`);
    } else if (name === 'replace' && /(^|\.)location$/.test(owner ? chainText(owner, sourceFile) : '')) {
      add('state-mutation', `${text}()`);
    } else if (MUTATOR_METHODS.has(name)) {
      // Fresh values (Array.from(...).sort()) are harmless; locals may alias app state (unknown);
      // globals and app objects (window.cart.items.push) are page writes.
      if (root !== null && READ_GLOBAL_CALLS.has(root)) return;
      if (root === null || declared.has(root) || root === 'document') unknownCalls.push(`${text}()`);
      else add('state-mutation', `${text}()`);
    } else if (!READ_METHODS.has(name)) {
      unknownCalls.push(`${text}()`);
    }
  };

  if (ts.isArrowFunction(root) || ts.isFunctionExpression(root)) {
    root.parameters.forEach((parameter) => ts.forEachChild(parameter, visit));
    visit(root.body);
  } else {
    ts.forEachChild(root, visit);
  }
  return { writes, unknownCalls: [...new Set(unknownCalls)].slice(0, 10), opaque: false };
}
