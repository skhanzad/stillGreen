import ts from 'typescript';

export const PLAYWRIGHT_MODULE = /^(@playwright\/(test|experimental-ct-[a-z0-9-]+)|playwright\/test)$/;

export interface ImportBinding {
  specifier: string;
  /** Imported name, `default` or `*`. */
  imported: string;
}

export interface FixtureOrigin {
  /** A test binding that comes from a non-Playwright module (a fixtures file). */
  kind: 'module';
  specifier: string;
  node: ts.Node;
}

export interface ExtendOrigin {
  /** `const test = base.extend({...})` in this file. */
  kind: 'extend';
  call: ts.CallExpression;
  declaration: ts.VariableDeclaration;
}

export interface PlaywrightBindings {
  testNames: Set<string>;
  expectNames: Set<string>;
  imports: Map<string, ImportBinding>;
  fixtures: Array<FixtureOrigin | ExtendOrigin>;
}

/**
 * The local names that refer to Playwright's `test` and `expect` in one file:
 * ES imports (named, aliased, default), CommonJS `require` destructuring, local fixture modules
 * that export `test`, `const it = test` aliases and `base.extend(...)` results.
 */
export function playwrightBindings(sourceFile: ts.SourceFile): PlaywrightBindings {
  const testNames = new Set<string>();
  const expectNames = new Set<string>();
  const imports = new Map<string, ImportBinding>();
  const fixtures: PlaywrightBindings['fixtures'] = [];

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
        fixtures.push({ kind: 'module', specifier, node: element });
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
          if (!PLAYWRIGHT_MODULE.test(specifier)) fixtures.push({ kind: 'module', specifier, node: element });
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
        if (!ts.isIdentifier(declaration.name) || !init) continue;
        const name = declaration.name.text;
        if (ts.isIdentifier(init) && testNames.has(init.text) && !testNames.has(name)) {
          testNames.add(name); // `const it = test`
          changed = true;
          continue;
        }
        if (ts.isIdentifier(init) && expectNames.has(init.text) && !expectNames.has(name)) {
          expectNames.add(name); // `const check = expect`
          changed = true;
          continue;
        }
        if (!testNames.has(name) && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === 'extend' && ts.isIdentifier(init.expression.expression) &&
          testNames.has(init.expression.expression.text)) {
          testNames.add(name);
          fixtures.push({ kind: 'extend', call: init, declaration });
          changed = true;
        }
        // `const expect = baseExpect.extend({...})` keeps being an expect.
        if (!expectNames.has(name) && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === 'extend' && ts.isIdentifier(init.expression.expression) &&
          expectNames.has(init.expression.expression.text)) {
          expectNames.add(name);
          changed = true;
        }
      }
    }
  }
  return { testNames, expectNames, imports, fixtures };
}
