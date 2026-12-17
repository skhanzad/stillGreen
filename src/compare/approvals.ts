import { APPROVALS_FILE } from '../audit/approvals.ts';
import { AuditError } from '../errors.ts';
import { testName } from './findings.ts';
import type { Revision } from './revisions.ts';
import type { ApprovalReport, ApprovalState, CompareApproval, MockExperiment, RuntimeOutcome, Side, StaticFinding } from './types.ts';

/**
 * Compare approvals live next to audit approvals in pw-audit.approvals.json, under a separate
 * "compare" array (the audit "approvals" array and its format are untouched). Each approval is
 * bound to a rule, project, test identity, path and a digest of both sides of the change, and
 * needs a reason. They are read from the trusted base revision by default, so a change cannot
 * approve itself; approvals that only exist in the head are listed as new, not applied.
 */

const MIN_REASON = 10;
/** Runtime results that can never be approved: a failing head test, an error, or an unfinished check. */
const NEVER_APPROVABLE = new Set(['head-test-fails', 'inconclusive']);

export function parseCompareApprovals(text: string | null, where: string): CompareApproval[] {
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AuditError('invalid-approvals', `${APPROVALS_FILE} (${where}) is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AuditError('invalid-approvals', `${APPROVALS_FILE} (${where}) must be a JSON object.`);
  const list = (parsed as { compare?: unknown }).compare;
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new AuditError('invalid-approvals', `${APPROVALS_FILE} (${where}): "compare" must be an array.`);
  return list.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const label = `${APPROVALS_FILE} (${where}): compare approval #${index + 1}`;
    for (const key of ['rule', 'file', 'change', 'reason'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).trim() === '') throw new AuditError('invalid-approvals', `${label} needs a non-empty "${key}".`);
    }
    if (typeof value.test !== 'string') throw new AuditError('invalid-approvals', `${label} needs "test" (the title path joined with " > ", "*" for a shared change, or "" for config).`);
    if (value.project !== undefined && value.project !== null && typeof value.project !== 'string') throw new AuditError('invalid-approvals', `${label}: "project" must be a string or null.`);
    if ((value.reason as string).trim().length < MIN_REASON) throw new AuditError('invalid-approvals', `${label} needs a real reason (at least ${MIN_REASON} characters).`);
    if (!/^[0-9a-f]{16}$/.test(value.change as string)) throw new AuditError('invalid-approvals', `${label} has a malformed "change" digest (16 hex characters, copied from the summary).`);
    return {
      rule: value.rule as string,
      project: (value.project as string | null | undefined) ?? null,
      file: value.file as string,
      test: value.test as string,
      change: value.change as string,
      reason: (value.reason as string).trim(),
    };
  });
}

export interface ApprovalSet {
  source: Side;
  trusted: CompareApproval[];
  /** Present only in the head version (shown for review; not applied unless --approvals head). */
  untrusted: CompareApproval[];
}

export function loadCompareApprovals(base: Revision, head: Revision, from: Side): ApprovalSet {
  const baseList = parseCompareApprovals(base.text(APPROVALS_FILE), 'base');
  const headList = parseCompareApprovals(head.text(APPROVALS_FILE), 'head');
  const same = (a: CompareApproval, b: CompareApproval) => JSON.stringify(a) === JSON.stringify(b);
  if (from === 'head') return { source: 'head', trusted: headList, untrusted: [] };
  return { source: 'base', trusted: baseList, untrusted: headList.filter((item) => !baseList.some((other) => same(item, other))) };
}

/** The subject an approval must name: one test, "*" for a change shared by several tests, "" for project-wide. */
export function approvalTest(tests: Array<{ titlePath: string[] }>): string {
  return tests.length === 1 ? testName(tests[0]!) : tests.length === 0 ? '' : '*';
}

export interface Approvable {
  rule: string;
  file: string;
  test: string;
  project: string | null;
  approval: ApprovalState;
}

export function staticApprovable(finding: StaticFinding, project: string | null): Approvable {
  return { rule: finding.rule, file: finding.after?.file ?? finding.before?.file ?? '', test: approvalTest(finding.tests), project, approval: finding.approval };
}

export function outcomeApprovable(outcome: RuntimeOutcome): Approvable {
  const identity = outcome.head ?? outcome.base!;
  return { rule: outcome.verdict, file: identity.file, test: testName(identity), project: outcome.project, approval: outcome.approval };
}

export function mockApprovable(experiment: MockExperiment): Approvable {
  return { rule: 'mock-dependency', file: experiment.mock.test.file, test: testName(experiment.mock.test), project: experiment.mock.test.project, approval: experiment.approval };
}

/**
 * Mark approved items in place and report applied, new, invalidated (same subject, different
 * change: the code was edited after approval) and stale (matching nothing) approvals.
 */
export function applyApprovals(set: ApprovalSet | null, items: Approvable[]): ApprovalReport {
  if (!set) return { source: 'none', applied: [], new: [], invalidated: [], stale: [] };
  const applied: CompareApproval[] = [];
  const invalidated: CompareApproval[] = [];
  const projectMatches = (approval: CompareApproval, item: Approvable) => approval.project === null || approval.project === item.project;
  for (const item of items) {
    if (item.approval.status === 'not-applicable' || NEVER_APPROVABLE.has(item.rule)) continue;
    const match = set.trusted.find((approval) => approval.rule === item.rule && approval.file === item.file && approval.test === item.test &&
      approval.change === item.approval.change && projectMatches(approval, item));
    if (match) {
      item.approval.status = 'approved';
      item.approval.reason = match.reason;
      if (!applied.includes(match)) applied.push(match);
    }
  }
  for (const approval of set.trusted) {
    if (applied.includes(approval)) continue;
    const sameSubject = items.some((item) => approval.rule === item.rule && approval.file === item.file && approval.test === item.test && projectMatches(approval, item));
    if (sameSubject) invalidated.push(approval);
  }
  const stale = set.trusted.filter((approval) => !applied.includes(approval) && !invalidated.includes(approval));
  return { source: set.source, applied, new: set.untrusted, invalidated, stale };
}

/** A ready-to-review approval entry for one item (never written automatically). */
export function approvalSnippet(item: Approvable): CompareApproval {
  return { rule: item.rule, project: item.project, file: item.file, test: item.test, change: item.approval.change, reason: '<why this change is intended>' };
}
