import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCompareSummary } from '../../src/schema/validate.ts';
import type { CompareSummary } from '../../src/compare/types.ts';

const EXAMPLES = fileURLToPath(new URL('../../examples/compare/', import.meta.url));

test('every published compare example matches the compare schema and its own exit code', () => {
  const files = readdirSync(EXAMPLES).filter((name) => name.endsWith('.json'));
  assert.ok(files.length >= 4, files.join(', '));
  const expected: Record<string, [number, CompareSummary['status']]> = {
    'pull-request-blocking.json': [1, 'blocking'],
    'fix-verified.json': [0, 'clean'],
    'static-only.json': [0, 'clean'],
    'mock-replay-refused.json': [1, 'blocking'],
  };
  for (const file of files) {
    const summary = JSON.parse(readFileSync(join(EXAMPLES, file), 'utf8')) as CompareSummary;
    assert.deepEqual(validateCompareSummary(summary).errors, [], file);
    assert.equal(summary.command, 'compare');
    if (expected[file]) assert.deepEqual([summary.exitCode, summary.status], expected[file], file);
    assert.doesNotMatch(JSON.stringify(summary), /"\/(Users|home|private|tmp)\//, `${file} contains no absolute local paths`);
  }
  const refused = JSON.parse(readFileSync(join(EXAMPLES, 'mock-replay-refused.json'), 'utf8')) as CompareSummary;
  assert.equal(refused.checks.mocks.state, 'refused');
  assert.equal(refused.mockExperiments[0]?.verdict, 'refused');
});
