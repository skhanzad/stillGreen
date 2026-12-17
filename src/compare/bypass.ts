import type { BodyModifier, CatchSite, EarlyReturn, Located, ModelTest } from './testmodel.ts';
import type { Confidence, Priority, RuleId } from './types.ts';

/**
 * Execution-path changes that can turn a failing test green without the app changing:
 * skips, fixmes, expected failures, focus, early returns and swallowed failures. Only what is
 * new in the head version is reported; a construct present on both sides is not a change.
 */

export interface BypassChange {
  rule: RuleId;
  priority: Priority;
  confidence: Confidence;
  before: Located | null;
  after: Located | null;
  explanation: string;
  nextAction: string;
}

function newOnly<T extends { canonical: string }>(base: T[], head: T[]): T[] {
  const pool = new Map<string, number>();
  for (const item of base) pool.set(item.canonical, (pool.get(item.canonical) ?? 0) + 1);
  return head.filter((item) => {
    const count = pool.get(item.canonical) ?? 0;
    if (count > 0) {
      pool.set(item.canonical, count - 1);
      return false;
    }
    return true;
  });
}

const declLocated = (test: ModelTest): Located => ({ line: test.line, endLine: test.line, start: test.start, end: test.start, snippet: test.snippet.split('\n')[0] ?? test.snippet });

function modifierChange(modifier: string, scope: 'test' | 'suite', test: ModelTest, before: Located | null, after: Located): BypassChange | null {
  const where = scope === 'suite' ? 'an enclosing describe block' : 'the test declaration';
  if (modifier === 'skip') {
    return { rule: 'test-skipped', priority: 'high', confidence: 'high', before, after, explanation: `The test is now skipped unconditionally by ${where} (${scope === 'suite' ? 'test.describe.skip' : 'test.skip'}): it no longer runs, so it can no longer fail.`, nextAction: 'Remove the skip, or record why the test may not run.' };
  }
  if (modifier === 'fixme') {
    return { rule: 'test-fixme', priority: 'high', confidence: 'high', before, after, explanation: `The test is now marked fixme by ${where}: Playwright does not run it.`, nextAction: 'Fix the test or the app instead of disabling the test.' };
  }
  if (modifier === 'fail') {
    return { rule: 'expected-failure', priority: 'review', confidence: 'high', before, after, explanation: `The test is now expected to fail (test.fail) by ${where}: a failure is reported as a pass, and a pass as a failure.`, nextAction: 'Confirm the known failure is tracked; remove test.fail once fixed.' };
  }
  void test;
  return null;
}

function bodyModifier(change: BodyModifier, where: string): BypassChange {
  if (change.kind === 'fail') {
    return { rule: 'expected-failure', priority: 'review', confidence: 'high', before: null, after: change, explanation: `test.fail() was added ${where}${change.conditional ? ' under a condition' : ''}: the test is expected to fail, so its failure no longer turns the run red.`, nextAction: 'Confirm the known failure is tracked.' };
  }
  if (change.conditional) {
    return { rule: 'conditional-skip', priority: 'review', confidence: 'medium', before: null, after: change, explanation: `A conditional test.${change.kind}() was added ${where}: ${change.snippet.replace(/\s+/g, ' ')}. Whether it applies in your CI cannot be decided statically.`, nextAction: 'Check the condition holds only where the feature truly does not apply.' };
  }
  return {
    rule: change.kind === 'fixme' ? 'test-fixme' : 'test-skipped', priority: 'high', confidence: 'high', before: null, after: change,
    explanation: `An unconditional test.${change.kind}() was added ${where}: the test stops before any check runs.`,
    nextAction: 'Remove the skip, or record why the test may not run.',
  };
}

function earlyReturn(ret: EarlyReturn): BypassChange {
  return ret.conditional
    ? { rule: 'unreachable-assertions', priority: 'review', confidence: 'medium', before: null, after: ret, explanation: `A conditional return was added before ${ret.assertionsAfter} check(s): on that path the test ends green without checking anything after line ${ret.line}.`, nextAction: 'Make sure the early-return path cannot be taken in the failing case.' }
    : { rule: 'unreachable-assertions', priority: 'high', confidence: 'high', before: null, after: ret, explanation: `An unconditional return at line ${ret.line} makes the ${ret.assertionsAfter} check(s) after it unreachable.`, nextAction: 'Remove the early return.' };
}

function swallowed(site: CatchSite): BypassChange | null {
  if (site.surfaces) return null; // rethrows, asserts or fails: the failure still surfaces
  if (site.guardsAssertions) {
    return { rule: 'suppressed-failure', priority: 'high', confidence: 'high', before: null, after: site,
      explanation: `${site.form === 'try-catch' ? 'A try/catch' : 'A .catch() handler'} around assertions swallows their failure without rethrowing: a failing check now passes silently.`,
      nextAction: 'Remove the catch, or rethrow after cleanup.' };
  }
  if (site.guardsActions) {
    return { rule: 'possibly-suppressed-failure', priority: 'review', confidence: 'medium', before: null, after: site,
      explanation: `${site.form === 'try-catch' ? 'A try/catch' : 'A .catch() handler'} now swallows failures of page actions: a broken interaction no longer fails the test.`,
      nextAction: 'Check that a failed action still fails the test downstream.' };
  }
  return null;
}

/** New bypass constructs in a matched (or added) head test compared with its base version. */
export function compareBypass(base: ModelTest | null, head: ModelTest): BypassChange[] {
  const changes: BypassChange[] = [];
  const baseMods = new Set(base?.modifiers ?? []);
  const baseSuiteMods = new Set(base?.suiteModifiers ?? []);
  for (const modifier of head.modifiers) {
    if (baseMods.has(modifier) || modifier === 'only') continue;
    const change = modifierChange(modifier, 'test', head, base ? declLocated(base) : null, declLocated(head));
    if (change) changes.push(change);
  }
  for (const modifier of new Set(head.suiteModifiers)) {
    if (baseSuiteMods.has(modifier) || modifier === 'only') continue;
    const change = modifierChange(modifier, 'suite', head, base ? declLocated(base) : null, declLocated(head));
    if (change) changes.push(change);
  }
  for (const modifier of newOnly(base?.facts.modifiers ?? [], head.facts.modifiers)) {
    if (modifier.kind !== 'slow') changes.push(bodyModifier(modifier, 'inside the test'));
  }
  for (const modifier of newOnly(base?.suiteConditions ?? [], head.suiteConditions)) {
    if (modifier.kind !== 'slow') changes.push(bodyModifier(modifier, 'in an enclosing describe block'));
  }
  const baseReturns = (base?.facts.returns ?? []).filter((ret) => ret.assertionsAfter > 0);
  for (const ret of newOnly(baseReturns, head.facts.returns.filter((r) => r.assertionsAfter > 0))) changes.push(earlyReturn(ret));
  for (const site of newOnly(base?.facts.catches ?? [], head.facts.catches)) {
    const change = swallowed(site);
    if (change) changes.push(change);
  }
  return changes;
}

type BypassFacts = { returns: EarlyReturn[]; catches: CatchSite[]; modifiers: BodyModifier[] };

/** Facts-level bypass comparison for hooks and helpers: body modifiers, early returns and swallowed failures. */
export function compareFunctionBypass(base: BypassFacts | null, head: BypassFacts, where = 'in a shared hook or helper'): BypassChange[] {
  const changes: BypassChange[] = [];
  for (const modifier of newOnly(base?.modifiers ?? [], head.modifiers)) {
    if (modifier.kind !== 'slow') changes.push(bodyModifier(modifier, where));
  }
  for (const ret of newOnly((base?.returns ?? []).filter((r) => r.assertionsAfter > 0), head.returns.filter((r) => r.assertionsAfter > 0))) changes.push(earlyReturn(ret));
  for (const site of newOnly(base?.catches ?? [], head.catches)) {
    const change = swallowed(site);
    if (change) changes.push(change);
  }
  return changes;
}

const DISCOVERY_KEYS = ['testDir', 'testMatch', 'testIgnore', 'grep', 'grepInvert', 'projects', 'forbidOnly', 'shard'];
const SNAPSHOT_KEYS = ['updateSnapshots', 'snapshotDir', 'snapshotPathTemplate', 'expect', 'ignoreSnapshots'];

export interface ConfigChange {
  rule: RuleId;
  priority: Priority;
  keys: string[];
  explanation: string;
}

/** Changes to the Playwright config that change which tests run, how often, or what a snapshot accepts. */
export function compareConfig(base: Map<string, string> | null, head: Map<string, string> | null): ConfigChange[] {
  if (!base || !head) return [];
  const keys = [...new Set([...base.keys(), ...head.keys()])].filter((name) => base.get(name) !== head.get(name)).sort();
  if (keys.length === 0) return [];
  const changes: ConfigChange[] = [];
  const retries = (map: Map<string, string>) => Number(map.get('retries')?.match(/retries:\s*(\d+)/)?.[1] ?? NaN);
  if (keys.includes('retries') && (retries(head) > (Number.isNaN(retries(base)) ? 0 : retries(base)) || (Number.isNaN(retries(head)) && head.has('retries')))) {
    changes.push({ rule: 'retries-increased', priority: 'review', keys: ['retries'], explanation: `Retries changed (${base.get('retries') ?? 'unset'} → ${head.get('retries') ?? 'unset'}): a flaky failure can now pass on retry.` });
  }
  const discovery = keys.filter((name) => DISCOVERY_KEYS.includes(name));
  const snapshot = keys.filter((name) => SNAPSHOT_KEYS.includes(name));
  const other = keys.filter((name) => !DISCOVERY_KEYS.includes(name) && !SNAPSHOT_KEYS.includes(name) && name !== 'retries');
  if (discovery.length > 0) changes.push({ rule: 'config-changed', priority: 'review', keys: discovery, explanation: `Test discovery or selection settings changed (${discovery.join(', ')}): tests may be excluded without any spec change.` });
  if (snapshot.length > 0) changes.push({ rule: 'config-changed', priority: 'review', keys: snapshot, explanation: `Snapshot or expect settings changed (${snapshot.join(', ')}): thresholds or update modes can accept different output.` });
  if (other.length > 0) changes.push({ rule: 'config-changed', priority: 'info', keys: other, explanation: `Other Playwright settings changed (${other.join(', ')}).` });
  return changes;
}
