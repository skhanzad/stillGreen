import type { Candidate } from '../types.ts';
import { parseErrors, parseSource } from './modules.ts';

/** Printed by the instrumented copy right before a candidate statement runs. */
export const HIT_MARKER = '__pw_audit_hit__';
/** Printed by the replay copy where the removed statement used to be. */
export const NOOP_MARKER = '__pw_audit_noop__';

function lineBreak(source: string): string {
  return source.includes('\r\n') ? '\r\n' : '\n';
}

function countBreaks(text: string): number {
  return (text.match(/\n/g) ?? []).length;
}

/**
 * The text that replaces a candidate statement. It is one block statement, so it stays valid as the
 * body of a braceless `if`/`else`/loop. It keeps one browser round trip (an empty evaluate on the same
 * page), so removing the patch does not also remove its timing, and it keeps the line count.
 */
export function noopText(candidate: Candidate, originalStatement: string, eol: string): string {
  const marker = JSON.stringify(`${NOOP_MARKER}:${candidate.id}`);
  const receiver = /^[A-Za-z_$][\w$]*$/.test(candidate.receiver) ? candidate.receiver : 'page';
  return `{ console.log(${marker}); await ${receiver}.evaluate(() => undefined); } /* pw-audit: removed ${candidate.id} */${eol.repeat(countBreaks(originalStatement))}`;
}

/** Replace exactly one statement with a no-op, preserving every other byte and all line numbers. */
export function replaceWithNoop(source: string, candidate: Candidate): string {
  const original = source.slice(candidate.start, candidate.end);
  return source.slice(0, candidate.start) + noopText(candidate, original, lineBreak(source)) + source.slice(candidate.end);
}

/**
 * Wrap each candidate statement as `{ console.log(hit); <statement> }` on its own lines, so a
 * braceless `if (x) await page.evaluate(...)` stays conditional and every line number is kept.
 */
export function instrument(source: string, candidates: Candidate[]): string {
  let out = source;
  for (const candidate of [...candidates].sort((a, b) => b.start - a.start)) {
    const marker = JSON.stringify(`${HIT_MARKER}:${candidate.id}`);
    out = `${out.slice(0, candidate.start)}{ console.log(${marker}); ${out.slice(candidate.start, candidate.end)} }${out.slice(candidate.end)}`;
  }
  return out;
}

export interface EditCheck {
  ok: boolean;
  problems: string[];
}

/** Verify a replay edit: same line count, untouched surroundings, no new syntax errors, statement gone. */
export function verifyNoopEdit(fileName: string, original: string, rewritten: string, candidate: Candidate): EditCheck {
  const problems: string[] = [];
  if (countBreaks(original) !== countBreaks(rewritten)) problems.push('line count changed');
  if (rewritten.slice(0, candidate.start) !== original.slice(0, candidate.start)) problems.push('text before the statement changed');
  const tailLength = original.length - candidate.end;
  if (rewritten.slice(rewritten.length - tailLength) !== original.slice(candidate.end)) problems.push('text after the statement changed');
  const replaced = rewritten.slice(candidate.start, rewritten.length - tailLength);
  if (!replaced.includes(`${NOOP_MARKER}:${candidate.id}`)) problems.push('no-op marker missing');
  if (replaced.includes(original.slice(candidate.start, candidate.end))) problems.push('original statement still present');
  const before = parseErrors(parseSource(fileName, original)).length;
  const after = parseErrors(parseSource(fileName, rewritten));
  if (after.length > before) problems.push(`edit introduced a syntax error: ${after[0]}`);
  return { ok: problems.length === 0, problems };
}

/** Verify instrumentation: same line count and every marker present exactly once. */
export function verifyInstrumentation(fileName: string, original: string, rewritten: string, candidates: Candidate[]): EditCheck {
  const problems: string[] = [];
  if (countBreaks(original) !== countBreaks(rewritten)) problems.push('line count changed');
  for (const candidate of candidates) {
    const occurrences = rewritten.split(`${HIT_MARKER}:${candidate.id}"`).length - 1;
    if (occurrences !== 1) problems.push(`marker for ${candidate.id} appears ${occurrences} times`);
  }
  const before = parseErrors(parseSource(fileName, original)).length;
  if (parseErrors(parseSource(fileName, rewritten)).length > before) problems.push('instrumentation introduced a syntax error');
  return { ok: problems.length === 0, problems };
}

/** A minimal unified diff of the replay edit, for humans. */
export function noopPatch(file: string, original: string, candidate: Candidate): string {
  const lines = original.split(/\r?\n/);
  const firstIndex = candidate.location.line - 1;
  const lastIndex = candidate.location.endLine - 1;
  const rewrittenLines = replaceWithNoop(original, candidate).split(/\r?\n/);
  const contextBefore = Math.max(0, firstIndex - 1);
  const contextAfter = Math.min(lines.length - 1, lastIndex + 1);
  const count = contextAfter - contextBefore + 1;
  const out = [`--- a/${file}`, `+++ b/${file} (replay: ${candidate.id} removed)`, `@@ -${contextBefore + 1},${count} +${contextBefore + 1},${count} @@`];
  for (let index = contextBefore; index < firstIndex; index += 1) out.push(` ${lines[index] ?? ''}`);
  for (let index = firstIndex; index <= lastIndex; index += 1) out.push(`-${lines[index] ?? ''}`);
  for (let index = firstIndex; index <= lastIndex; index += 1) out.push(`+${rewrittenLines[index] ?? ''}`);
  for (let index = lastIndex + 1; index <= contextAfter; index += 1) out.push(` ${lines[index] ?? ''}`);
  return out.join('\n');
}
