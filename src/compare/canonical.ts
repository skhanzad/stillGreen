import ts from 'typescript';

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed, omitTrailingSemicolon: false });

/**
 * Formatting- and comment-insensitive text of a node: quote style, numeric separators, whitespace,
 * line breaks and comments are normalized; literal values, negation and arguments are preserved.
 * Identifiers listed in `aliases` are replaced by the canonical text of their const initializer.
 */
export function canonical(node: ts.Node, sourceFile: ts.SourceFile, aliases?: ReadonlyMap<string, ts.Expression>): string {
  const transformer = (context: ts.TransformationContext) => {
    const seen = new Set<string>();
    const visit = (current: ts.Node): ts.Node => {
      if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
        return ts.factory.createStringLiteral(current.text);
      }
      if (ts.isNumericLiteral(current)) {
        const value = Number(current.text.replace(/_/g, ''));
        return Number.isFinite(value) ? ts.factory.createNumericLiteral(String(value)) : current;
      }
      if (aliases && ts.isIdentifier(current) && aliases.has(current.text) && !seen.has(current.text) && !isPropertyName(current)) {
        const target = aliases.get(current.text)!;
        seen.add(current.text);
        const replaced = ts.visitNode(target, visit) as ts.Node;
        seen.delete(current.text);
        // Factory updates of the parent add parentheses only where precedence needs them.
        return replaced;
      }
      return ts.visitEachChild(current, visit, context);
    };
    return (root: ts.Node) => ts.visitNode(root, visit) as ts.Node;
  };
  try {
    const result = ts.transform(node, [transformer]);
    const out = result.transformed[0] ?? node;
    const text = printer.printNode(ts.EmitHint.Unspecified, out, sourceFile);
    result.dispose();
    return squash(text);
  } catch {
    return squash(node.getText(sourceFile));
  }
}

function isPropertyName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  return false;
}

/**
 * Collapse whitespace outside string and template literals, and drop it around member access,
 * brackets and separators, so line breaks the printer keeps from the source (multi-line chains
 * and argument lists) do not change the canonical text. Literal contents are never touched.
 */
function squash(text: string): string {
  const out: string[] = [];
  let code = '';
  const flush = () => {
    out.push(code.replace(/\s+/g, ' ').replace(/([(\[.])\s+/g, '$1').replace(/\s+([)\],;.]|\?\.)/g, '$1'));
    code = '';
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char !== '"' && char !== "'" && char !== '`') {
      code += char;
      continue;
    }
    flush();
    let end = index + 1;
    while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1;
    out.push(text.slice(index, end + 1));
    index = end;
  }
  flush();
  return out.join('').trim();
}

/** Token-set similarity (Jaccard) of two canonical texts, for structural matching of edited tests. */
export function similarity(a: string, b: string): number {
  const tokens = (text: string) => new Set(text.split(/[^A-Za-z0-9_$'"]+/).filter((token) => token.length > 1));
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export interface LiteralValue {
  kind: 'string' | 'number' | 'regex' | 'boolean' | 'null' | 'other';
  value: string | number | boolean | null;
}

/** The static value of an expression when it is a plain literal (including `-1` and no-substitution templates). */
export function literalOf(node: ts.Expression | undefined): LiteralValue | null {
  if (!node) return null;
  let current: ts.Expression = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return { kind: 'string', value: current.text };
  if (ts.isNumericLiteral(current)) return { kind: 'number', value: Number(current.text.replace(/_/g, '')) };
  if (ts.isPrefixUnaryExpression(current) && current.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(current.operand)) {
    return { kind: 'number', value: -Number(current.operand.text.replace(/_/g, '')) };
  }
  if (ts.isRegularExpressionLiteral(current)) return { kind: 'regex', value: current.text };
  if (current.kind === ts.SyntaxKind.TrueKeyword) return { kind: 'boolean', value: true };
  if (current.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'boolean', value: false };
  if (current.kind === ts.SyntaxKind.NullKeyword) return { kind: 'null', value: null };
  return null;
}
