import { createHash } from 'node:crypto';
import type { Located, ModelTest } from './testmodel.ts';
import type { Confidence, Priority, RuleId, Span, StaticFinding, TestIdentity } from './types.ts';

/** Stable identifiers and approval digests for static findings. */

export function digest(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

export function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The text an approval is bound to: canonical form when available, otherwise whitespace-normalized source. */
export function textOf(located: (Located & { canonical?: string }) | null): string {
  if (!located) return '';
  return located.canonical ?? squash(located.snippet);
}

export function spanOf(file: string, located: Located | null): Span | null {
  if (!located) return null;
  return { file, line: located.line, endLine: located.endLine, snippet: located.snippet };
}

export function identityOf(test: ModelTest, project: string | null): TestIdentity {
  return { file: test.file, titlePath: [...test.titlePath], line: test.line, project };
}

export function testName(identity: Pick<TestIdentity, 'titlePath'>): string {
  return identity.titlePath.join(' > ');
}

const CATEGORY: Record<RuleId, StaticFinding['category']> = {
  'assertion-removed': 'assertion', 'assertion-relaxed': 'assertion', 'bound-relaxed': 'assertion', 'expected-value-changed': 'assertion',
  'assertion-changed': 'assertion', 'assertion-not-awaited': 'assertion', 'assertion-made-conditional': 'assertion', 'assertion-replaced': 'assertion',
  'test-removed': 'bypass', 'test-file-removed': 'bypass', 'test-skipped': 'bypass', 'test-fixme': 'bypass', 'conditional-skip': 'bypass',
  'expected-failure': 'bypass', 'focused-only': 'bypass', 'unreachable-assertions': 'bypass', 'suppressed-failure': 'bypass',
  'possibly-suppressed-failure': 'bypass', 'helper-changed': 'helper', 'hook-changed': 'helper', 'snapshot-changed': 'config',
  'config-changed': 'config', 'retries-increased': 'config', 'mock-added': 'mock', 'mock-changed': 'mock', 'mock-unsupported': 'mock',
};

export interface FindingInput {
  rule: RuleId;
  priority: Priority;
  confidence: Confidence;
  /** File the before/after spans are in (project-relative); `beforeFile` when it differs on the base side. */
  file: string;
  beforeFile?: string;
  tests: TestIdentity[];
  affectedTests?: number;
  before: (Located & { canonical?: string }) | null;
  after: (Located & { canonical?: string }) | null;
  explanation: string;
  nextAction: string;
  evidence?: string[];
  excludedTests?: TestIdentity[];
  /** Hook and helper edits are reported once, as helper findings, whatever the rule. */
  shared?: boolean;
}

/** Collects findings with stable, de-duplicated ids. */
export class FindingSet {
  readonly list: StaticFinding[] = [];
  private readonly seen = new Map<string, number>();

  add(input: FindingInput): StaticFinding {
    const change = digest(input.rule, textOf(input.before), textOf(input.after)).slice(0, 16);
    const anchor = input.tests.map((test) => `${test.file}::${testName(test)}`).join('|') || input.file;
    const base = `f-${digest(input.rule, anchor, change).slice(0, 12)}`;
    const count = (this.seen.get(base) ?? 0) + 1;
    this.seen.set(base, count);
    const finding: StaticFinding = {
      id: count === 1 ? base : `${base}-${count}`,
      rule: input.rule,
      category: input.shared ? 'helper' : CATEGORY[input.rule],
      priority: input.priority,
      confidence: input.confidence,
      tests: input.tests,
      affectedTests: input.affectedTests ?? input.tests.length,
      before: spanOf(input.beforeFile ?? input.file, input.before),
      after: spanOf(input.file, input.after),
      explanation: input.explanation,
      nextAction: input.nextAction,
      evidence: input.evidence ?? [],
      approval: { status: input.priority === 'info' ? 'not-applicable' : 'unapproved', reason: null, change },
      excludedTests: input.excludedTests ?? [],
    };
    this.list.push(finding);
    return finding;
  }
}

const PRIORITY_ORDER: Record<Priority, number> = { high: 0, review: 1, info: 2 };

export function sortFindings(findings: StaticFinding[]): StaticFinding[] {
  return findings.sort((a, b) =>
    PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
    (a.after?.file ?? a.before?.file ?? '').localeCompare(b.after?.file ?? b.before?.file ?? '') ||
    (a.after?.line ?? a.before?.line ?? 0) - (b.after?.line ?? b.before?.line ?? 0) ||
    a.id.localeCompare(b.id));
}
