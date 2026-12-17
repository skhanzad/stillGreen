import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditError } from '../errors.ts';
import type { Approval, Candidate } from '../types.ts';

export const APPROVALS_FILE = 'pw-audit.approvals.json';
const MIN_REASON = 10;

/**
 * Approved exceptions live in the project (and in code review), scoped by file, test title path
 * and the statement fingerprint. Editing the statement changes the fingerprint and voids the approval.
 */
export function loadApprovals(projectRoot: string, file = APPROVALS_FILE): Approval[] {
  const path = join(projectRoot, file);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new AuditError('invalid-approvals', `${file} is not valid JSON: ${(error as Error).message}`);
  }
  const list = (parsed as { approvals?: unknown })?.approvals;
  if (!Array.isArray(list)) throw new AuditError('invalid-approvals', `${file} must contain {"approvals": [...]}.`);
  return list.map((entry, index) => {
    const value = entry as Partial<Record<keyof Approval, unknown>>;
    for (const key of ['file', 'test', 'fingerprint', 'reason'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).trim() === '') {
        throw new AuditError('invalid-approvals', `${file}: approval #${index + 1} needs a non-empty "${key}".`);
      }
    }
    if ((value.reason as string).trim().length < MIN_REASON) {
      throw new AuditError('invalid-approvals', `${file}: approval #${index + 1} needs a real reason (at least ${MIN_REASON} characters).`);
    }
    if (!/^[0-9a-f]{16}$/.test(value.fingerprint as string)) {
      throw new AuditError('invalid-approvals', `${file}: approval #${index + 1} has a malformed fingerprint.`);
    }
    return { file: value.file as string, test: value.test as string, fingerprint: value.fingerprint as string, reason: (value.reason as string).trim() };
  });
}

export function testKey(titlePath: string[]): string {
  return titlePath.join(' > ');
}

export function findApproval(approvals: Approval[], candidate: Candidate): Approval | null {
  return approvals.find((approval) =>
    approval.file === candidate.file && approval.test === testKey(candidate.test.titlePath) && approval.fingerprint === candidate.fingerprint) ?? null;
}

/** Approvals for audited files/tests that no longer match any statement: the code changed since approval. */
export function staleApprovals(approvals: Approval[], auditedTests: Array<{ file: string; titlePath: string[] }>, candidates: Candidate[]): Approval[] {
  return approvals.filter((approval) => {
    const audited = auditedTests.some((test) => test.file === approval.file && testKey(test.titlePath) === approval.test);
    return audited && !candidates.some((candidate) => findApproval([approval], candidate));
  });
}

export function approvalSnippet(candidate: Candidate): string {
  return JSON.stringify({
    file: candidate.file,
    test: testKey(candidate.test.titlePath),
    fingerprint: candidate.fingerprint,
    reason: '<why this patch is an intentional fixture>',
  }, null, 2);
}
