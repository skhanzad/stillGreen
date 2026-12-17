import ts from 'typescript';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { analyzeBrowserFunction } from './browser-effects.ts';
import { toPosix } from '../util/text.ts';

/** Methods that run code inside the browser. */
export const EVALUATE_METHODS = new Set(['evaluate', 'evaluateHandle', 'evaluateAll', '$eval', '$$eval']);
export const INJECTION_METHODS = new Set(['addInitScript', 'addScriptTag']);

export interface PatchSignal {
  file: string;
  line: number;
  signal: string;
}

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function parseSource(fileName: string, source: string): ts.SourceFile {
  const kind = /\.[cm]?tsx$/.test(fileName) || fileName.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : /\.[cm]?ts$/.test(fileName)
      ? ts.ScriptKind.TS
      : /\.jsx$/.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
}

export function parseErrors(sourceFile: ts.SourceFile): string[] {
  const diagnostics = (sourceFile as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  return diagnostics.slice(0, 5).map((diagnostic) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    return `line ${line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
  });
}

/** Resolve `./helpers` from a spec file to a file inside the project root, or null. */
export function resolveRelativeModule(projectRoot: string, fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const stem = base.replace(/\.(m|c)?js$/, '');
  const candidates = [base, ...EXTENSIONS.map((ext) => stem + ext), ...EXTENSIONS.map((ext) => resolve(base, `index${ext}`))];
  for (const candidate of candidates) {
    const rel = relative(projectRoot, candidate);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

export interface LoadedModule {
  absFile: string;
  relFile: string;
  sourceFile: ts.SourceFile;
}

const moduleCache = new Map<string, LoadedModule>();

export function loadModule(projectRoot: string, absFile: string): LoadedModule {
  const cached = moduleCache.get(absFile);
  if (cached) return cached;
  const loaded = {
    absFile,
    relFile: toPosix(relative(projectRoot, absFile)),
    sourceFile: parseSource(absFile, readFileSync(absFile, 'utf8')),
  };
  moduleCache.set(absFile, loaded);
  return loaded;
}

/** Find a top-level declaration (function, const, class) by name in a module. */
export function findDeclaration(sourceFile: ts.SourceFile, name: string): ts.Node | null {
  for (const statement of sourceFile.statements) {
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) {
      return statement;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
      }
    }
    if (name === 'default' && ts.isExportAssignment(statement)) return statement.expression;
  }
  return null;
}

/**
 * Coarse static search for page patches inside a helper, page object or fixture definition:
 * evaluate-family calls whose browser function writes, and init/script injections.
 */
export function findPatchSignals(node: ts.Node, sourceFile: ts.SourceFile, relFile: string): PatchSignal[] {
  const signals: PatchSignal[] = [];
  const visit = (current: ts.Node) => {
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      const method = current.expression.name.text;
      const line = sourceFile.getLineAndCharacterOfPosition(current.getStart(sourceFile)).line + 1;
      if (EVALUATE_METHODS.has(method)) {
        const fnArg = method === '$eval' || method === '$$eval' ? current.arguments[1] : current.arguments[0];
        const effects = analyzeBrowserFunction(fnArg, sourceFile);
        if (effects.writes.length > 0) {
          signals.push({ file: relFile, line, signal: `${method}: ${effects.writes.map((write) => write.signal).join(', ')}` });
        }
      } else if (INJECTION_METHODS.has(method)) {
        signals.push({ file: relFile, line, signal: method });
      }
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return signals;
}
