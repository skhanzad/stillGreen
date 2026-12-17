import { similarity } from './canonical.ts';
import type { FileModel, ModelTest } from './testmodel.ts';
import type { SpecFilePair } from './inventory.ts';
import type { Confidence, IdentityIssue, MatchMethod } from './types.ts';

export interface MatchedPair {
  base: ModelTest | null;
  head: ModelTest | null;
  method: MatchMethod | null;
  confidence: Confidence | null;
}

export interface MatchResult {
  pairs: MatchedPair[];
  issues: IdentityIssue[];
}

const SIMILAR = 0.6;

function titleKey(test: ModelTest): string {
  return test.titlePath.join('\u0000');
}

/** Tests whose title path occurs more than once in their file cannot be identified by title. */
function duplicates(tests: ModelTest[]): Set<ModelTest> {
  const counts = new Map<string, number>();
  for (const test of tests) counts.set(titleKey(test), (counts.get(titleKey(test)) ?? 0) + 1);
  return new Set(tests.filter((test) => (counts.get(titleKey(test)) ?? 0) > 1));
}

/**
 * Pair tests across the two revisions. Never by line number: by mapped file and full title path,
 * then by unique structural correspondence (title edits), then by an exact unique body elsewhere (moves).
 */
export function matchTests(specs: SpecFilePair[], baseModels: Map<string, FileModel>, headModels: Map<string, FileModel>): MatchResult {
  const pairs: MatchedPair[] = [];
  const issues: IdentityIssue[] = [];
  const leftoverBase: ModelTest[] = [];
  const leftoverHead: ModelTest[] = [];

  for (const model of [...baseModels.values(), ...headModels.values()]) {
    const side = baseModels.get(model.file) === model ? 'base' : 'head';
    for (const error of model.parseErrors.slice(0, 1)) {
      issues.push({ kind: 'parse-error', side, file: model.file, line: Number(error.match(/line (\d+)/)?.[1] ?? 1), reason: `Syntax error: ${error}`, blocksReplay: true });
    }
    const dupes = duplicates(model.tests);
    for (const test of model.tests) {
      if (test.dynamicTitle) {
        issues.push({
          kind: 'dynamic-title', side, file: model.file, line: test.line,
          reason: test.inLoop
            ? 'The test is declared in a loop or callback, so its title and count are only known at run time; it is matched by structure, not title.'
            : 'The title is not a literal string, so it is matched by structure, not title.',
          blocksReplay: test.inLoop,
        });
      }
      if (dupes.has(test)) {
        issues.push({ kind: 'duplicate-identity', side, file: model.file, line: test.line, reason: `Another test in this file has the same title path (${test.titlePath.join(' › ')}).`, blocksReplay: true });
      }
    }
  }

  for (const spec of specs) {
    const baseModel = spec.base ? baseModels.get(spec.base) : undefined;
    const headModel = spec.head ? headModels.get(spec.head) : undefined;
    const baseTests = [...(baseModel?.tests ?? [])];
    const headTests = [...(headModel?.tests ?? [])];
    const renamedFile = spec.base !== null && spec.head !== null && spec.base !== spec.head;
    const baseDupes = duplicates(baseTests);
    const headDupes = duplicates(headTests);
    const titleable = (test: ModelTest, dupes: Set<ModelTest>) => !test.dynamicTitle && !dupes.has(test);

    // 1. Same full title path (unique on both sides).
    for (const base of [...baseTests]) {
      if (!titleable(base, baseDupes)) continue;
      const head = headTests.find((candidate) => titleable(candidate, headDupes) && titleKey(candidate) === titleKey(base));
      if (!head) continue;
      pairs.push({ base, head, method: renamedFile ? 'renamed-file-and-title' : 'path-and-title', confidence: 'high' });
      baseTests.splice(baseTests.indexOf(base), 1);
      headTests.splice(headTests.indexOf(head), 1);
    }
    // 2. Identical body, unique on both sides: the title was edited.
    structural(baseTests, headTests, (a, b) => a.bodyCanonical === b.bodyCanonical, 'structure', 'high');
    // 3. Similar body, mutual best and unique.
    structural(baseTests, headTests, (a, b) => similarity(a.bodyCanonical, b.bodyCanonical) >= SIMILAR, 'similar-structure', 'medium');
    leftoverBase.push(...baseTests);
    leftoverHead.push(...headTests);
  }

  // 4. Moves across files: an identical body that exists exactly once among the leftovers.
  for (const base of [...leftoverBase]) {
    const candidates = leftoverHead.filter((head) => head.bodyCanonical === base.bodyCanonical && head.file !== base.file);
    const rivals = leftoverBase.filter((other) => other !== base && other.bodyCanonical === base.bodyCanonical);
    if (candidates.length === 1 && rivals.length === 0) {
      pairs.push({ base, head: candidates[0]!, method: 'moved', confidence: 'medium' });
      leftoverBase.splice(leftoverBase.indexOf(base), 1);
      leftoverHead.splice(leftoverHead.indexOf(candidates[0]!), 1);
    } else if (candidates.length > 1) {
      issues.push({ kind: 'ambiguous-move', side: 'base', file: base.file, line: base.line, reason: `${candidates.length} head tests have the same body as this removed test; it is reported as removed, not moved.`, blocksReplay: false });
    }
  }
  for (const base of leftoverBase) pairs.push({ base, head: null, method: null, confidence: null });
  for (const head of leftoverHead) pairs.push({ base: null, head, method: null, confidence: null });

  pairs.sort((a, b) => {
    const left = a.head ?? a.base!;
    const right = b.head ?? b.base!;
    return left.file.localeCompare(right.file) || left.line - right.line;
  });
  return { pairs, issues };

  function structural(baseTests: ModelTest[], headTests: ModelTest[], same: (a: ModelTest, b: ModelTest) => boolean, method: MatchMethod, confidence: Confidence) {
    for (const base of [...baseTests]) {
      const candidates = headTests.filter((head) => same(base, head));
      if (candidates.length !== 1) continue;
      const head = candidates[0]!;
      const reverse = baseTests.filter((other) => same(other, head));
      if (reverse.length !== 1) continue;
      pairs.push({ base, head, method, confidence });
      baseTests.splice(baseTests.indexOf(base), 1);
      headTests.splice(headTests.indexOf(head), 1);
    }
  }
}
