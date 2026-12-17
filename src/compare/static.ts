import { posix } from 'node:path';
import { compareAssertions, type AssertionChange } from './assertions.ts';
import { compareBypass, compareConfig, compareFunctionBypass, type BypassChange } from './bypass.ts';
import { digest, FindingSet, identityOf, sortFindings, testName } from './findings.ts';
import { configProperties, within, type Inventory } from './inventory.ts';
import { matchTests } from './matching.ts';
import { evaluateRoute } from './mocks.ts';
import type { Revision } from './revisions.ts';
import { buildFileModel, focused, testKey, type Assertion, type FileModel, type Located, type ModelHook, type ModelTest, type RouteCall } from './testmodel.ts';
import { aliasPrefixes, helperClosure, ModelCache, resolveModule, type HelperDef, type OpaqueUse } from './trace.ts';
import type { IdentityIssue, MockRegistration, PairStatus, StaticFinding, TestIdentity, TestPair, TestSide } from './types.ts';

/**
 * Static comparison: test identity, assertion strength, execution-path bypasses, hooks, helpers,
 * snapshots, config and network mocks. Reads revision blobs only; never runs project code.
 */

export interface MockSite {
  registration: MockRegistration;
  route: RouteCall;
  test: ModelTest;
}

export interface MatchedTest {
  pair: TestPair;
  base: ModelTest | null;
  head: ModelTest | null;
}

export interface StaticResult {
  pairs: TestPair[];
  matched: MatchedTest[];
  findings: StaticFinding[];
  issues: IdentityIssue[];
  mocks: MockRegistration[];
  mockSites: Map<string, MockSite>;
  notices: string[];
  baseModels: Map<string, FileModel>;
  headModels: Map<string, FileModel>;
}

const SNAPSHOT_MATCHERS = new Set(['toHaveScreenshot', 'toMatchSnapshot']);

const asLocated = (test: ModelTest): Located & { canonical: string } =>
  ({ line: test.line, endLine: test.endLine, start: test.start, end: test.end, snippet: test.snippet, canonical: test.declCanonical });

const located = (line: number, snippet: string, canonical?: string): Located & { canonical?: string } =>
  ({ line, endLine: line, start: 0, end: 0, snippet, ...(canonical === undefined ? {} : { canonical }) });

function sideOf(test: ModelTest, project: string | null): TestSide {
  return {
    identity: identityOf(test, project),
    endLine: test.endLine,
    dynamicTitle: test.dynamicTitle,
    modifiers: [...test.suiteModifiers.map((mod) => `describe.${mod}`), ...test.modifiers],
    assertionCount: test.facts.assertions.length,
  };
}

function pairOf(base: ModelTest | null, head: ModelTest | null, method: TestPair['match'], project: string | null, fileRemoved: boolean): TestPair {
  const changes: string[] = [];
  let status: PairStatus;
  if (!base) {
    status = 'added';
    changes.push('new test');
  } else if (!head) {
    status = 'removed';
    changes.push(fileRemoved ? 'spec file deleted' : 'test deleted');
  } else {
    const renamed = base.file !== head.file || testName(base) !== testName(head);
    if (base.file !== head.file) changes.push(`moved from ${base.file}`);
    if (testName(base) !== testName(head)) changes.push(`title: "${testName(base)}" → "${testName(head)}"`);
    const mods = (test: ModelTest) => [...test.suiteModifiers.map((mod) => `describe.${mod}`), ...test.modifiers].join(',');
    if (mods(base) !== mods(head)) changes.push(`modifiers: [${mods(base)}] → [${mods(head)}]`);
    const conditions = (test: ModelTest) => test.suiteConditions.map((item) => item.canonical).join('\n');
    if (conditions(base) !== conditions(head)) changes.push('suite-level skip/fixme/fail conditions changed');
    const bodyChanged = base.bodyCanonical !== head.bodyCanonical;
    if (bodyChanged) changes.push('body edited');
    status = bodyChanged || mods(base) !== mods(head) || conditions(base) !== conditions(head) ? 'edited' : renamed ? 'renamed' : 'unchanged';
  }
  const key = `${base ? testKey(base) : ''}\u0000${head ? testKey(head) : ''}`;
  return {
    id: `t-${digest(key).slice(0, 12)}`,
    status,
    base: base ? sideOf(base, project) : null,
    head: head ? sideOf(head, project) : null,
    match: method,
    changes,
  };
}

export function analyzeStatic(base: Revision, head: Revision, inventory: Inventory, project: string | null): StaticResult {
  const notices: string[] = [];
  const findings = new FindingSet();
  base.preload(inventory.specs.flatMap((spec) => (spec.base ? [spec.base] : [])));
  head.preload(inventory.specs.flatMap((spec) => (spec.head ? [spec.head] : [])));
  const baseModels = new Map<string, FileModel>();
  const headModels = new Map<string, FileModel>();
  for (const spec of inventory.specs) {
    if (spec.base) baseModels.set(spec.base, buildFileModel(spec.base, base.text(spec.base) ?? ''));
    if (spec.head) headModels.set(spec.head, buildFileModel(spec.head, head.text(spec.head) ?? ''));
  }
  const baseCache = new ModelCache(base, baseModels);
  const headCache = new ModelCache(head, headModels);
  const match = matchTests(inventory.specs, baseModels, headModels);
  const issues = [...match.issues];
  const removedSpecFiles = new Set(inventory.specs.filter((spec) => spec.head === null).map((spec) => spec.base!));
  const matched: MatchedTest[] = match.pairs.map((item) => ({
    pair: pairOf(item.base, item.head, item.method ? { method: item.method, confidence: item.confidence ?? 'medium' } : null, project, Boolean(item.base && removedSpecFiles.has(item.base.file))),
    base: item.base,
    head: item.head,
  }));
  const headOf = new Map<ModelTest, ModelTest>();
  const pairByHead = new Map<ModelTest, MatchedTest>();
  for (const item of matched) {
    if (item.base && item.head) headOf.set(item.base, item.head);
    if (item.head) pairByHead.set(item.head, item);
  }
  const id = (test: ModelTest) => identityOf(test, project);

  // ---------------------------------------------------------------- removed tests
  const removedByFile = new Map<string, ModelTest[]>();
  for (const item of matched) {
    if (!item.base || item.head) continue;
    if (removedSpecFiles.has(item.base.file)) {
      removedByFile.set(item.base.file, [...(removedByFile.get(item.base.file) ?? []), item.base]);
      continue;
    }
    const count = item.base.facts.assertions.length;
    findings.add({
      rule: 'test-removed', priority: count > 0 ? 'high' : 'review', confidence: 'high', file: item.base.file, tests: [id(item.base)],
      before: asLocated(item.base), after: null,
      explanation: `The test "${testName(item.base)}" was deleted together with its ${count} assertion(s); no head test matches it by title or by body.`,
      nextAction: 'Confirm the behaviour it checked is covered elsewhere, or restore the test.',
    });
  }
  for (const [file, tests] of removedByFile) {
    const assertions = tests.reduce((sum, test) => sum + test.facts.assertions.length, 0);
    findings.add({
      rule: 'test-file-removed', priority: 'high', confidence: 'high', file, tests: tests.map(id),
      before: located(1, `${file}: ${tests.map((test) => testName(test)).join(' | ')}`), after: null,
      explanation: `The spec file ${file} was deleted with ${tests.length} test(s) and ${assertions} assertion(s). Reported once for the file.`,
      nextAction: 'Confirm the deleted tests are obsolete or covered elsewhere.',
      excludedTests: tests.map(id),
    });
  }

  // ---------------------------------------------------------------- assertions and bypasses, helpers included
  const aliases = aliasPrefixes(head);
  const opaque: OpaqueUse[] = [];
  const origin = new Map<Assertion, { file: string; helper: string | null }>();
  const changedHelpers = new Map<string, { base: HelperDef; head: HelperDef; tests: ModelTest[] }>();
  const shared = new Map<string, { change: AssertionChange; tests: ModelTest[]; helpers: Set<string> }>();
  const tracedFiles = new Set<string>();
  const effective = (test: ModelTest, closure: Map<string, HelperDef>): Assertion[] => {
    const list: Assertion[] = [];
    for (const assertion of test.facts.assertions) {
      origin.set(assertion, { file: test.file, helper: null });
      list.push(assertion);
    }
    for (const def of closure.values()) {
      for (const assertion of def.facts.assertions) {
        origin.set(assertion, { file: def.file, helper: def.key });
        list.push(assertion);
      }
    }
    return list;
  };
  const addTestChange = (test: ModelTest, change: AssertionChange | BypassChange, beforeFile: string, afterFile: string) => {
    findings.add({
      rule: change.rule, priority: change.priority, confidence: change.confidence, file: afterFile, beforeFile, tests: [id(test)],
      before: change.before, after: change.after, explanation: change.explanation, nextAction: change.nextAction,
    });
  };

  for (const item of matched) {
    const { base: b, head: h } = item;
    if (!h) continue;
    const headClosure = helperClosure(headCache, h.file, h.facts, aliases, opaque);
    for (const def of headClosure.values()) tracedFiles.add(def.file);
    if (!b) continue;
    const baseClosure = helperClosure(baseCache, b.file, b.facts, aliases, []);
    for (const def of baseClosure.values()) tracedFiles.add(def.file);
    for (const [key, headDef] of headClosure) {
      const baseDef = baseClosure.get(key);
      if (!baseDef || baseDef.canonical === headDef.canonical) continue;
      const entry = changedHelpers.get(key) ?? { base: baseDef, head: headDef, tests: [] };
      entry.tests.push(h);
      changedHelpers.set(key, entry);
      item.pair.changes.push(`helper edited: ${headDef.name}() in ${headDef.file}`);
    }
    for (const change of compareAssertions(effective(b, baseClosure), effective(h, headClosure))) {
      const from = change.before ? origin.get(change.before) : undefined;
      const to = change.after ? origin.get(change.after) : undefined;
      const fromHelper = !from || from.helper !== null;
      const toHelper = !to || to.helper !== null;
      if (fromHelper && toHelper) {
        // Entirely inside shared helpers: report once, listing every affected test.
        const key = [change.rule, from?.helper ?? '', to?.helper ?? '', change.before?.canonical ?? '', change.after?.canonical ?? ''].join('\u0000');
        const entry = shared.get(key) ?? { change, tests: [], helpers: new Set<string>() };
        if (!entry.tests.includes(h)) entry.tests.push(h);
        if (from?.helper) entry.helpers.add(from.helper);
        if (to?.helper) entry.helpers.add(to.helper);
        shared.set(key, entry);
        continue;
      }
      addTestChange(h, change, from?.file ?? b.file, to?.file ?? h.file);
    }
    for (const change of compareBypass(b, h)) addTestChange(h, change, b.file, h.file);
  }
  for (const entry of shared.values()) {
    const { change } = entry;
    const helpers = [...entry.helpers].map((key) => key.replace(/^(.*)#(.*)$/, '$2() in $1'));
    const from = change.before ? origin.get(change.before) : undefined;
    const to = change.after ? origin.get(change.after) : undefined;
    findings.add({
      rule: change.rule, priority: change.priority, confidence: change.confidence, shared: true,
      file: to?.file ?? from?.file ?? '', beforeFile: from?.file, tests: entry.tests.map(id), affectedTests: entry.tests.length,
      before: change.before, after: change.after,
      explanation: `${change.explanation} The change is in ${helpers.join(', ')}, shared by ${entry.tests.length} test(s); reported once.`,
      nextAction: change.nextAction,
    });
  }
  for (const [key, entry] of changedHelpers) {
    const where = `in helper ${entry.head.name}()`;
    const bypasses = compareFunctionBypass(entry.base.facts, entry.head.facts, where);
    for (const change of bypasses) {
      findings.add({
        rule: change.rule, priority: change.priority, confidence: change.confidence, shared: true, file: entry.head.file, tests: entry.tests.map(id),
        affectedTests: entry.tests.length, before: change.before, after: change.after,
        explanation: `${change.explanation} (${entry.tests.length} test(s) call it; reported once.)`, nextAction: change.nextAction,
      });
    }
    const assertive = entry.base.facts.assertions.length + entry.head.facts.assertions.length > 0;
    const reported = bypasses.length > 0 || [...shared.values()].some((item) => item.helpers.has(key));
    if (!reported) {
      findings.add({
        rule: 'helper-changed', priority: assertive ? 'review' : 'info', confidence: 'medium', file: entry.head.file, tests: entry.tests.map(id),
        affectedTests: entry.tests.length,
        before: { ...entry.base.located, canonical: entry.base.canonical }, after: { ...entry.head.located, canonical: entry.head.canonical },
        explanation: `Helper ${entry.head.name}() changed and is used by ${entry.tests.length} test(s) in scope. No assertion was removed or weakened by a rule; the runtime comparison shows whether behaviour changed.`,
        nextAction: 'Review the helper diff once; it applies to every listed test.',
      });
    }
  }

  // ---------------------------------------------------------------- hooks
  const hookKey = (hook: ModelHook) => `${hook.suitePath.join(' > ')}#${hook.kind}#${hook.ordinal}`;
  for (const spec of inventory.specs) {
    const baseModel = spec.base ? baseModels.get(spec.base) : undefined;
    const headModel = spec.head ? headModels.get(spec.head) : undefined;
    if (!baseModel || !headModel) continue;
    const baseHooks = new Map(baseModel.hooks.map((hook) => [hookKey(hook), hook]));
    const headHooks = new Map(headModel.hooks.map((hook) => [hookKey(hook), hook]));
    for (const key of new Set([...baseHooks.keys(), ...headHooks.keys()])) {
      const b = baseHooks.get(key) ?? null;
      const h = headHooks.get(key) ?? null;
      if (b && h && b.canonical === h.canonical) continue;
      const affected = new Set<ModelTest>(headModel.tests.filter((test) => test.hookKeys.includes(key)));
      for (const test of baseModel.tests) if (test.hookKeys.includes(key) && headOf.has(test)) affected.add(headOf.get(test)!);
      const tests = [...affected];
      for (const test of tests) pairByHead.get(test)?.pair.changes.push(`hook edited: ${key.replace(/^#/, '')}`);
      const kind = (h ?? b)!.kind;
      const label = `${kind} hook${(h ?? b)!.suitePath.length > 0 ? ` of "${(h ?? b)!.suitePath.join(' > ')}"` : ''}`;
      const changes: Array<AssertionChange | BypassChange> = [
        ...compareAssertions(b?.facts.assertions ?? [], h?.facts.assertions ?? []),
        ...(h ? compareFunctionBypass(b?.facts ?? null, h.facts, `in the ${label}`) : []),
      ];
      for (const change of changes) {
        findings.add({
          rule: change.rule, priority: change.priority, confidence: change.confidence, shared: true, file: headModel.file, beforeFile: baseModel.file,
          tests: tests.map(id), affectedTests: tests.length, before: change.before, after: change.after,
          explanation: `${change.explanation} (In the ${label}; it runs for ${tests.length} test(s); reported once.)`, nextAction: change.nextAction,
        });
      }
      for (const route of newRoutes(b?.facts.routes ?? [], h?.facts.routes ?? [])) {
        findings.add({
          rule: 'mock-added', priority: 'review', confidence: 'medium', shared: true, file: headModel.file, tests: tests.map(id), affectedTests: tests.length,
          before: null, after: route,
          explanation: `A network mock for ${route.urlText} was added to the ${label}. ${evaluateRoute(route, [], 'hook').reason}`,
          nextAction: 'Check that the test still exercises the real response where it matters.',
        });
      }
      if (changes.length === 0) {
        findings.add({
          rule: 'hook-changed', priority: 'review', confidence: 'medium', shared: true, file: headModel.file, beforeFile: baseModel.file,
          tests: tests.map(id), affectedTests: tests.length,
          before: b, after: h,
          explanation: `The ${label} was ${!b ? 'added' : !h ? 'removed' : 'edited'}; it runs for ${tests.length} test(s). Setup changes can change what a test sees without touching its body.`,
          nextAction: 'Review the hook diff once; the runtime comparison shows whether outcomes changed.',
        });
      }
    }
  }

  // ---------------------------------------------------------------- focus (.only)
  for (const model of headModels.values()) {
    if (!model.hasFocus) continue;
    const newlyFocused = model.tests.filter((test) => {
      if (!focused(test)) return false;
      const base = pairByHead.get(test)?.base;
      return !(base && focused(base));
    });
    if (newlyFocused.length === 0) continue;
    const others = [...headModels.values()].flatMap((other) => other.tests).filter((test) => !focused(test));
    const configText = inventory.configRel ? head.text(inventory.configRel) : null;
    const forbid = configText !== null ? configProperties(inventory.configRel!, configText).get('forbidOnly') : undefined;
    findings.add({
      rule: 'focused-only', priority: 'high', confidence: 'high', file: model.file, tests: newlyFocused.map(id),
      before: null, after: asLocated(newlyFocused[0]!),
      explanation: `test.only / describe.only was added: while it is present Playwright runs only the focused test(s) and silently skips the other ${others.length} test(s) in scope.`,
      nextAction: 'Remove .only before merging; set forbidOnly in CI to make it an error.',
      evidence: [forbid ? `config: ${forbid}` : 'config: forbidOnly is not set, so a focused test does not fail the run'],
      excludedTests: others.slice(0, 200).map(id),
    });
  }

  // ---------------------------------------------------------------- snapshots
  const snapshotDirs = new Map<string, string[]>();
  for (const file of inventory.files) {
    if (file.role !== 'snapshot' || file.status === 'unchanged') continue;
    if (!file.inScope && !inventory.testRoots.some((root) => within(file.head ?? file.base!, root))) continue;
    const path = file.head ?? file.base!;
    const dir = posix.dirname(path);
    snapshotDirs.set(dir, [...(snapshotDirs.get(dir) ?? []), `${file.status}: ${posix.basename(path)}${file.status === 'renamed' ? ` (from ${file.base})` : ''}`]);
  }
  for (const [dir, list] of snapshotDirs) {
    const spec = dir.replace(/-snapshots$/, '');
    // `<spec>-snapshots/` belongs to one spec; a custom snapshotPathTemplate folder may serve any test.
    const owners = headModels.has(spec) ? [headModels.get(spec)!] : [...headModels.values()];
    const tests = owners.flatMap((model) => model.tests).filter((test) => test.facts.assertions.some((assertion) => SNAPSHOT_MATCHERS.has(assertion.matcher)));
    findings.add({
      rule: 'snapshot-changed', priority: 'review', confidence: 'high', file: dir, tests: tests.map(id),
      before: null, after: located(1, list.join('\n')),
      explanation: `${list.length} snapshot baseline file(s) changed in ${dir}: the expected output itself changed, so a visual or snapshot check can pass against a different baseline.`,
      nextAction: 'Look at the old and new baseline images or files side by side before accepting them.',
      evidence: list,
    });
  }

  // ---------------------------------------------------------------- config
  if (inventory.configRel) {
    const baseText = base.text(inventory.configRel);
    const headText = head.text(inventory.configRel);
    const baseProps = baseText === null ? null : configProperties(inventory.configRel, baseText);
    const headProps = headText === null ? null : configProperties(inventory.configRel, headText);
    for (const change of compareConfig(baseProps, headProps)) {
      const before = change.keys.map((key) => baseProps?.get(key) ?? `${key}: (unset)`).join('\n');
      const after = change.keys.map((key) => headProps?.get(key) ?? `${key}: (unset)`).join('\n');
      findings.add({
        rule: change.rule, priority: change.priority, confidence: 'high', file: inventory.configRel, tests: [],
        before: located(1, before, before), after: located(1, after, after),
        explanation: change.explanation, nextAction: 'Review the config diff; it applies to every test.',
        evidence: change.keys.map((key) => `${key}: ${baseProps?.get(key) ?? '(unset)'} → ${headProps?.get(key) ?? '(unset)'}`),
      });
    }
  }

  // ---------------------------------------------------------------- network mocks
  const mocks: MockRegistration[] = [];
  const mockSites = new Map<string, MockSite>();
  for (const item of matched) {
    const h = item.head;
    if (!h) continue;
    const baseRoutes = item.base?.facts.routes ?? [];
    const pool = baseRoutes.map((route) => route.canonical);
    h.facts.routes.forEach((route, ordinal) => {
      const same = pool.indexOf(route.canonical);
      const sameUrl = baseRoutes.find((other) => other.urlText === route.urlText && other.canonical !== route.canonical) ?? null;
      const change: MockRegistration['change'] = same >= 0 ? 'unchanged' : sameUrl ? 'changed' : 'added';
      if (same >= 0) pool.splice(same, 1);
      const eligibility = evaluateRoute(route, h.facts.routes, 'test');
      const registration: MockRegistration = {
        id: `m-${digest(testKey(h), route.canonical, String(ordinal)).slice(0, 10)}`,
        test: id(h),
        span: { file: h.file, line: route.line, endLine: route.endLine, snippet: route.snippet },
        receiver: route.receiver,
        method: route.method,
        url: route.urlText,
        origin: eligibility.origin,
        change,
        eligibility: eligibility.supported ? 'supported' : 'unsupported',
        reason: eligibility.reason,
      };
      mocks.push(registration);
      mockSites.set(registration.id, { registration, route, test: h });
      if (change === 'unchanged') return;
      findings.add({
        rule: change === 'added' ? 'mock-added' : 'mock-changed', priority: item.base ? 'review' : 'info', confidence: 'medium', file: h.file,
        tests: [id(h)], before: sameUrl, after: route,
        explanation: `A network mock for ${route.urlText} was ${change === 'added' ? 'added' : 'changed'}${item.base ? '' : ' in a new test'}: the test receives a stubbed response instead of the app's own. ${eligibility.supported ? 'It can be replayed with --replay-mocks to see whether the test depends on it.' : `It cannot be replayed: ${eligibility.reason}`}`,
        nextAction: eligibility.supported ? 'Run compare with --replay-mocks against a disposable local service.' : 'Review what the stubbed response hides.',
        evidence: [`mock ${registration.id}`, `eligibility: ${registration.eligibility}`],
      });
    });
  }

  // ---------------------------------------------------------------- changed support files nobody was traced to
  for (const file of inventory.files) {
    if (file.role !== 'test-support' || file.status === 'unchanged') continue;
    const path = file.head ?? file.base!;
    if (tracedFiles.has(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    const importers = [...headModels.values()].filter((model) => [...model.imports.values()].some((binding) => resolveModule(head, model.file, binding.specifier) === path));
    const tests = importers.flatMap((model) => model.tests);
    const text = `${base.text(file.base ?? '') ?? ''}\n${head.text(file.head ?? '') ?? ''}`;
    findings.add({
      rule: 'helper-changed', priority: tests.length > 0 && /\bexpect\s*[.(]/.test(text) ? 'review' : 'info', confidence: tests.length > 0 ? 'medium' : 'low',
      shared: true, file: path, beforeFile: file.base ?? undefined, tests: tests.map(id), affectedTests: tests.length,
      before: file.base ? located(1, `${file.base} (${file.status})`, `${file.base}:${base.blob(file.base)}`) : null,
      after: file.head ? located(1, `${file.head} (${file.status})`, `${file.head}:${head.blob(file.head)}`) : null,
      explanation: tests.length > 0
        ? `Test support file ${path} was ${file.status}; ${tests.length} test(s) import it (fixtures or helpers used indirectly).`
        : `Test support file ${path} was ${file.status}, but no test in scope was traced to it statically.`,
      nextAction: 'Review the file diff; the runtime comparison covers its effect on the listed tests.',
    });
  }

  // ---------------------------------------------------------------- identity issues for helpers we could not read
  const seenOpaque = new Set<string>();
  for (const use of opaque) {
    const key = `${use.file}\u0000${use.specifier}`;
    if (seenOpaque.has(key)) continue;
    seenOpaque.add(key);
    issues.push({
      kind: 'opaque-import', side: 'head', file: use.file, line: 1, blocksReplay: false,
      reason: `${use.name}() comes from "${use.specifier}", a path alias or unresolvable module; its body was not compared, so changes inside it are not reflected in static findings.`,
    });
  }
  if (inventory.ownershipProblem) notices.push(inventory.ownershipProblem);
  return {
    pairs: matched.map((item) => item.pair),
    matched,
    findings: sortFindings(findings.list),
    issues,
    mocks,
    mockSites,
    notices,
    baseModels,
    headModels,
  };
}

function newRoutes(base: RouteCall[], head: RouteCall[]): RouteCall[] {
  const pool = base.map((route) => route.canonical);
  return head.filter((route) => {
    const index = pool.indexOf(route.canonical);
    if (index >= 0) {
      pool.splice(index, 1);
      return false;
    }
    return true;
  });
}

export function identityKey(identity: TestIdentity): string {
  return `${identity.file}::${identity.titlePath.join(' > ')}`;
}
