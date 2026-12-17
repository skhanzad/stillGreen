import { ASYNC_MATCHERS, KNOWN_MATCHERS, type Assertion } from './testmodel.ts';
import type { Confidence, Priority, RuleId } from './types.ts';

/**
 * One-to-one alignment of the assertions of a test (or hook/helper) before and after a change,
 * and the rules that classify each difference. Logical weakening is claimed only when the
 * original passing set is a strict subset under known matcher semantics; everything else that
 * changed is a review item with a precise reason.
 */

export interface AssertionChange {
  rule: RuleId;
  priority: Priority;
  confidence: Confidence;
  before: Assertion | null;
  after: Assertion | null;
  explanation: string;
  nextAction: string;
}

const EXACT_STRING = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveText']);
const EXACT_NUMBER = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveCount', 'toHaveLength']);
const SNAPSHOT = new Set(['toHaveScreenshot', 'toMatchSnapshot', 'toMatchAriaSnapshot']);
/** before → after pairs where the after matcher accepts a strict superset with the same argument. */
const RELAXED_MATCHER: Array<[string, string, string]> = [
  ['toStrictEqual', 'toEqual', 'strict equality became loose equality (undefined properties and class types are no longer checked)'],
  ['toEqual', 'toMatchObject', 'full equality became a partial object match (extra properties are now accepted)'],
  ['toStrictEqual', 'toMatchObject', 'strict equality became a partial object match'],
  ['toBeVisible', 'toBeAttached', 'a visibility check became an attached-to-the-DOM check (hidden elements now pass)'],
];

const RESTORE = 'If the requirement did not change, restore the original check. If it did, record the reason as a reviewed approval so the change is explicit.';

const key = (a: Assertion) => [a.subjectKind, a.subject, a.matcher, a.negated, a.soft, a.poll, a.args.join('\u0001'), a.options ?? ''].join('\u0002');
const subjectKey = (a: Assertion) => `${a.subjectKind}\u0002${a.subject}`;
const shape = (a: Assertion) => [a.matcher, a.negated, a.args.join('\u0001')].join('\u0002');
const show = (a: Assertion) => a.snippet.replace(/\s+/g, ' ').trim();

interface Interval {
  lo: number;
  hi: number;
  loInc: boolean;
  hiInc: boolean;
}

/** The set of numbers an assertion accepts: a sorted union of disjoint, non-touching intervals. */
type NumberSet = Interval[];

const ALL: Interval = { lo: -Infinity, hi: Infinity, loInc: false, hiInc: false };

function complement(set: NumberSet): NumberSet {
  const out: NumberSet = [];
  let cursor: { at: number; inc: boolean } = { at: -Infinity, inc: false };
  for (const item of set) {
    if (item.lo > cursor.at || (item.lo === cursor.at && cursor.inc && !item.loInc)) {
      out.push({ lo: cursor.at, hi: item.lo, loInc: cursor.inc, hiInc: !item.loInc });
    }
    cursor = { at: item.hi, inc: !item.hiInc };
  }
  if (cursor.at < Infinity) out.push({ lo: cursor.at, hi: Infinity, loInc: cursor.inc, hiInc: false });
  return out.filter((item) => item.lo < item.hi || (item.lo === item.hi && item.loInc && item.hiInc));
}

function numeric(a: Assertion): NumberSet | null {
  let set: NumberSet | null = null;
  if (a.matcher === 'toBeTruthy' && a.args.length === 0) set = [{ lo: -Infinity, hi: 0, loInc: false, hiInc: false }, { lo: 0, hi: Infinity, loInc: false, hiInc: false }];
  else if (a.matcher === 'toBeFalsy' && a.args.length === 0) set = [{ lo: 0, hi: 0, loInc: true, hiInc: true }];
  else if (a.literal?.kind === 'number') {
    const n = a.literal.value as number;
    if (EXACT_NUMBER.has(a.matcher)) set = [{ lo: n, hi: n, loInc: true, hiInc: true }];
    else if (a.matcher === 'toBeGreaterThan') set = [{ lo: n, hi: Infinity, loInc: false, hiInc: false }];
    else if (a.matcher === 'toBeGreaterThanOrEqual') set = [{ lo: n, hi: Infinity, loInc: true, hiInc: false }];
    else if (a.matcher === 'toBeLessThan') set = [{ lo: -Infinity, hi: n, loInc: false, hiInc: false }];
    else if (a.matcher === 'toBeLessThanOrEqual') set = [{ lo: -Infinity, hi: n, loInc: false, hiInc: true }];
  }
  if (!set) return null;
  return a.negated ? complement(set) : set;
}

function within(inner: Interval, outer: Interval): boolean {
  const loOk = inner.lo > outer.lo || (inner.lo === outer.lo && (outer.loInc || !inner.loInc));
  const hiOk = inner.hi < outer.hi || (inner.hi === outer.hi && (outer.hiInc || !inner.hiInc));
  return loOk && hiOk;
}

/** Is every number in `inner` also in `outer`? (Intervals of `outer` never touch, so each inner piece needs one container.) */
function subset(inner: NumberSet, outer: NumberSet): boolean {
  return inner.every((piece) => outer.some((container) => within(piece, container)));
}

function describeInterval(i: Interval): string {
  if (i.lo === i.hi) return `exactly ${i.lo}`;
  if (within(ALL, i)) return 'any number';
  const parts: string[] = [];
  if (Number.isFinite(i.lo)) parts.push(`${i.loInc ? '≥' : '>'} ${i.lo}`);
  if (Number.isFinite(i.hi)) parts.push(`${i.hiInc ? '≤' : '<'} ${i.hi}`);
  return parts.join(' and ');
}

function describeSet(set: NumberSet): string {
  if (set.length === 2 && set[0]!.hi === set[1]!.lo && !set[0]!.hiInc && !set[1]!.loInc && !Number.isFinite(set[0]!.lo) && !Number.isFinite(set[1]!.hi)) {
    return `any value except ${set[0]!.hi}`;
  }
  return set.map(describeInterval).join(' or ') || 'nothing';
}

function finding(rule: RuleId, priority: Priority, before: Assertion | null, after: Assertion | null, explanation: string, nextAction = RESTORE, confidence: Confidence = 'high'): AssertionChange {
  return { rule, priority, confidence, before, after, explanation, nextAction };
}

const STRING_FAMILY: Record<string, 'text' | 'value'> = {
  toHaveText: 'text', toContainText: 'text', toBe: 'value', toEqual: 'value', toStrictEqual: 'value', toContain: 'value',
};

/**
 * Compare two string checks on the same subject by what they accept. `stronger`: the head accepts
 * a subset (e.g. containing "accepted" → exactly "Payment accepted"). `relaxed`: a strict superset
 * (e.g. exactly "Total: $22.00" → containing "$22"). Null when undecided.
 */
function stringRelation(b: Assertion, h: Assertion): 'stronger' | 'relaxed' | null {
  if (b.negated || h.negated || b.literal?.kind !== 'string' || h.literal?.kind !== 'string') return null;
  const family = STRING_FAMILY[b.matcher];
  if (!family || family !== STRING_FAMILY[h.matcher] || (b.options ?? '') !== (h.options ?? '')) return null;
  const before = String(b.literal.value);
  const after = String(h.literal.value);
  const baseContains = !EXACT_STRING.has(b.matcher);
  const headContains = !EXACT_STRING.has(h.matcher);
  if (!baseContains && !headContains) return before === after ? 'stronger' : null;
  if (baseContains && after.includes(before)) return 'stronger';
  if (headContains && before.includes(after) && (!baseContains || before !== after)) return 'relaxed';
  return null;
}

/** Classify a pair of assertions on the same subject. Returns null when the change is equivalent or stronger. */
function relation(b: Assertion, h: Assertion): AssertionChange | null {
  if (key(b) === key(h)) return null;
  const custom = [b.matcher, h.matcher].filter((matcher) => !KNOWN_MATCHERS.has(matcher));
  if (custom.length > 0) {
    return finding('assertion-changed', 'review', b, h, `A custom matcher is involved (${custom.join(', ')}); its semantics are unknown, so no weakening is claimed.`,
      'Review the custom matcher change by hand.', 'low');
  }
  if (b.soft !== h.soft || b.poll !== h.poll) {
    const what = b.soft !== h.soft
      ? h.soft ? 'became a soft assertion (expect.soft): a failure still fails the test, but the test keeps running after it' : 'became a hard assertion'
      : h.poll ? 'became a polling assertion (expect.poll)' : 'is no longer polled';
    const rest = relation({ ...b, soft: h.soft, poll: h.poll }, h);
    return rest ?? finding('assertion-changed', 'review', b, h, `The check ${what}. Soft mode alone is not a bypass.`, 'Confirm the mode change is intended.', 'medium');
  }
  const nb = numeric(b);
  const nh = numeric(h);
  if (nb && nh) {
    if (subset(nb, nh) && !subset(nh, nb)) {
      return finding('bound-relaxed', 'high', b, h,
        `The accepted range on the same ${b.subjectKind === 'count' ? 'count' : 'value'} widened from ${describeSet(nb)} to ${describeSet(nh)}: the original passing set is a strict subset.`);
    }
    if (subset(nh, nb)) return null; // narrower or equal: stronger
    if (nb.length === 1 && nh.length === 1 && nb[0]!.lo === nb[0]!.hi && nh[0]!.lo === nh[0]!.hi) {
      return finding('expected-value-changed', 'review', b, h, `The expected value changed from ${nb[0]!.lo} to ${nh[0]!.lo}. This can be a deliberate requirement change.`,
        'Confirm the new value is the requirement, then approve it with a reason; otherwise restore it.', 'high');
    }
    return finding('assertion-changed', 'review', b, h, `The accepted range changed from ${describeSet(nb)} to ${describeSet(nh)} (neither contains the other).`, 'Confirm the new range is the requirement.');
  }
  if (b.negated !== h.negated) {
    return finding('assertion-changed', 'review', b, h, `The check was ${h.negated ? 'negated' : 'un-negated'} (.not), so it now passes for the opposite outcome.`, 'Confirm the expected behavior flipped on purpose.');
  }
  // String acceptance sets: exact L accepts {L}; contains L accepts every string that includes L.
  const strings = stringRelation(b, h);
  if (strings === 'stronger') return null;
  if (strings === 'relaxed') {
    const before = String(b.literal!.value);
    const after = String(h.literal!.value);
    return finding('assertion-relaxed', 'high', b, h, EXACT_STRING.has(b.matcher) && before === after
      ? `The check was relaxed from exact equality to substring containment with the same value ${JSON.stringify(before)}: every value that passed before still passes, and more now pass.`
      : `The check was relaxed from ${EXACT_STRING.has(b.matcher) ? 'exactly' : 'containing'} ${JSON.stringify(before)} to containing ${JSON.stringify(after)}, which is part of it: every value that passed before still passes, and more now pass.`);
  }
  for (const [from, to, what] of RELAXED_MATCHER) {
    if (b.matcher === from && h.matcher === to && b.args.join() === h.args.join() && !b.negated) {
      return finding('assertion-relaxed', 'high', b, h, `The check was relaxed: ${what}.`);
    }
  }
  for (const [from, to] of RELAXED_MATCHER) if (h.matcher === from && b.matcher === to && b.args.join() === h.args.join()) return null;

  if (b.matcher === h.matcher) {
    if (SNAPSHOT.has(b.matcher)) {
      return finding('assertion-changed', 'review', b, h, `The snapshot name or options changed:`, 'Check that the snapshot still covers the same state.');
    }
    if (b.args.join('\u0001') !== h.args.join('\u0001')) {
      if (b.literal && h.literal && b.literal.kind === h.literal.kind && b.literal.kind !== 'regex') {
        return finding('expected-value-changed', 'review', b, h,
          `The expected value changed from ${JSON.stringify(b.literal.value)} to ${JSON.stringify(h.literal.value)}. This can be a deliberate requirement change.`,
          'Confirm the new value is the requirement, then approve it with a reason; otherwise restore it.');
      }
      if (b.literal?.kind === 'regex' || h.literal?.kind === 'regex') {
        return finding('assertion-changed', 'review', b, h, `The expected pattern changed: ${b.args[0] ?? ''} → ${h.args[0] ?? ''}. Whether it accepts more cannot be decided statically.`, 'Check which values the new pattern accepts.');
      }
      return finding('assertion-changed', 'review', b, h, `The expected arguments changed:`, 'Check that the new expectation still covers the requirement.');
    }
    if ((b.options ?? '') !== (h.options ?? '')) {
      return finding('assertion-changed', 'review', b, h, `The assertion options changed (${b.options ?? 'none'} → ${h.options ?? 'none'}), for example its timeout.`, 'Check that a changed timeout does not hide a slow or missing state.', 'medium');
    }
  }
  if (b.literal && !h.literal && h.args.length === 0) {
    return finding('assertion-changed', 'review', b, h, `The value check was replaced by ${h.matcher}(): the expected value ${JSON.stringify(b.literal.value)} is no longer checked.`,
      'Restore the value check unless the value no longer matters.');
  }
  return finding('assertion-changed', 'review', b, h, `The matcher changed from ${b.matcher} to ${h.matcher}:`, 'Check that the new matcher still covers the requirement.', 'medium');
}

function flags(b: Assertion, h: Assertion): AssertionChange[] {
  const out: AssertionChange[] = [];
  if (b.awaited && !h.awaited && (ASYNC_MATCHERS.has(h.matcher) || h.poll)) {
    out.push(finding('assertion-not-awaited', 'review', b, h, 'The assertion is no longer awaited: an un-awaited web-first assertion may never be checked before the test ends.', 'Add await back.'));
  }
  if (!b.conditional && h.conditional) {
    out.push(finding('assertion-made-conditional', 'review', b, h, 'The assertion now runs only on some paths (inside a condition, loop, callback or catch).', 'Check that the condition cannot skip the check in the failing case.'));
  }
  return out;
}

/** Pair i-th with i-th in order of appearance among items sharing a key. */
function pairBy(base: Assertion[], head: Assertion[], keyOf: (a: Assertion) => string): Array<[Assertion, Assertion]> {
  const pairs: Array<[Assertion, Assertion]> = [];
  const pool = new Map<string, Assertion[]>();
  for (const h of head) {
    const list = pool.get(keyOf(h)) ?? [];
    list.push(h);
    pool.set(keyOf(h), list);
  }
  for (const b of base) {
    const list = pool.get(keyOf(b));
    const h = list?.shift();
    if (h) pairs.push([b, h]);
  }
  return pairs;
}

export function compareAssertions(baseList: Assertion[], headList: Assertion[]): AssertionChange[] {
  const changes: AssertionChange[] = [];
  let base = [...baseList];
  let head = [...headList];
  const take = (pairs: Array<[Assertion, Assertion]>) => {
    const usedB = new Set(pairs.map(([b]) => b));
    const usedH = new Set(pairs.map(([, h]) => h));
    base = base.filter((b) => !usedB.has(b));
    head = head.filter((h) => !usedH.has(h));
  };
  // 1. Identical assertions (moved, duplicated, reordered or reformatted) — only await/condition flags matter.
  const exact = pairBy(base, head, key);
  for (const [b, h] of exact) changes.push(...flags(b, h));
  take(exact);
  // 2. Same subject: an edited check.
  const sameSubject = pairBy(base, head, subjectKey);
  for (const [b, h] of sameSubject) {
    const change = relation(b, h);
    if (change) changes.push(change);
    changes.push(...flags(b, h));
  }
  take(sameSubject);
  // 3. Same matcher and arguments on a different subject: the locator changed.
  const sameShape = pairBy(base, head, shape);
  for (const [b, h] of sameShape) {
    changes.push(finding('assertion-changed', 'review', b, h, `The checked subject changed from ${b.subject} to ${h.subject}; the expectation is the same.`, 'Check that the new locator targets the same element.', 'medium'));
    changes.push(...flags(b, h));
  }
  take(sameShape);
  // 4. Left over: removed, unless an added check sits at the same place (same step or action) — then it is a replacement to review.
  for (const b of base) {
    const index = head.findIndex((h) => (b.step !== null && h.step === b.step) || (b.anchor !== null && h.anchor === b.anchor));
    if (index >= 0) {
      const h = head.splice(index, 1)[0]!;
      changes.push(finding('assertion-replaced', 'review', b, h, `The check ${show(b)} was replaced by ${show(h)} at the same point in the test. Whether the new check covers the old requirement cannot be verified statically.`,
        'Confirm the replacement checks the same requirement.', 'medium'));
      continue;
    }
    changes.push(finding('assertion-removed', 'high', b, null, 'This assertion is gone and nothing on the same subject replaces it.'));
  }
  return changes;
}
