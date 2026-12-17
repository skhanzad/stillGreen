# `pw-audit compare` on real codebases (static mode)

Recorded 2026-12-16 on macOS 26.7.3 arm64, Node.js 23.7.0, with the `feature/compare` build at `05a70f3`.

**Question.** On real projects and real history, does `compare --static` run reliably, see the tests, and report findings a reviewer can trust?

**Short answer.** It ran on every repository, never crashed and took 0.5–4.8 s a run. It recognized essentially all tests in 11 of 16 projects. But two projects lost most of their tests with **no warning and exit 0** (a false "clean"), and two more were unusable because of file naming. Of a hand-checked sample of findings, 29% were useful, 27% accurate but noise, and **44% were wrong**. Static mode is not ready to gate merges on real projects. Fixes are listed at the end, in priority order.

Only static mode was run. Running A/B/C or mock replay means executing each project's app and tests on this machine. An automatic safety check blocked that, and it needs the maintainer's explicit go-ahead (see "Not run").

## Setup

- **Projects.** 16 public projects that use `@playwright/test`: lexical, tldraw, cal.com, n8n, mermaid-live-editor, grafana, freeCodeCamp, AFFiNE, twenty, documenso, actual, Milkdown, swr, starlight, material-ui, immich.
- **Cloning.** Shallow clones that include blobs; pw-audit refuses partial clones on purpose. Revisions are in the appendix.
- **Replays.** For each project, up to 30 of the most recent non-merge commits that touched the Playwright test directory (40 for mermaid-live-editor). Each ran:
  ```sh
  pw-audit compare <test dir> --base <commit>^ --head <commit> --static --json --config <config>
  ```
  from the Playwright project directory. That is 356 replays in total.
- **Harness.** [`experiments/real-codebases/`](../../experiments/real-codebases/) (`clone.sh`, `sweep.mjs`, `analyze.mjs`, `recall.mjs`). Static mode reads Git objects only, and no project code ran.
- **Precision.** A stratified sample of 45 findings: up to 4 per rule, each from a different project where possible, leaving out the one 500-finding commit discussed below. Each was judged against the real diff and commit message: *useful*, *accurate but noise*, or *incorrect*. Three reviewers worked in parallel, and 5 of their "incorrect" calls were re-checked by hand. All 5 held.
- **Misses.** Every commit whose test diff removes more `expect(` lines than it adds, but where compare reported no assertion or test finding. Each candidate was then checked by hand.

## Results

### Robustness and speed

| Project | Replays | Exit 0 / 2 | Median (max) time | Findings (high/review/info) |
|---|---|---|---|---|
| facebook/lexical | 24 | 24 / 0 | 1.4 s (1.5) | 539 (24/508/7) |
| tldraw/tldraw | 26 | 26 / 0 | 0.7 s (0.8) | 7 (0/7/0) |
| calcom/cal.com | 27 | 0 / 27 | 0.5 s (0.7) | — |
| n8n-io/n8n | 21 | 21 / 0 | 4.4 s (4.8) | 56 (15/38/3) |
| mermaid-js/mermaid-live-editor | 40 | 40 / 0 | 0.7 s (0.7) | 42 (10/30/2) |
| grafana/grafana | 12 | 12 / 0 | 2.9 s (4.3) | 5 (0/1/4) |
| freeCodeCamp/freeCodeCamp | 21 | 21 / 0 | 1.1 s (1.3) | 53 (28/22/3) |
| toeverything/AFFiNE | 19 | 19 / 0 | 1.1 s (1.2) | 18 (11/7/0) |
| twentyhq/twenty | 1 | 1 / 0 | 0.8 s | 0 |
| documenso/documenso | 30 | 30 / 0 | 3.2 s (3.7) | 119 (18/80/21) |
| actualbudget/actual | 30 | 30 / 0 | 0.9 s (1.0) | 188 (9/175/4) |
| Milkdown/milkdown | 30 | 30 / 0 | 0.8 s (0.8) | 8 (1/7/0) |
| vercel/swr | 5 | 5 / 0 | 0.6 s (0.6) | 1 (0/1/0) |
| withastro/starlight | 30 | 30 / 0 | 0.5 s (0.7) | 22 (0/1/21) |
| mui/material-ui | 10 | 10 / 0 | 0.7 s (0.7) | 22 (1/20/1) |
| immich-app/immich | 30 | 0 / 30 | 0.5 s (0.5) | — |

- Across 356 replays there were no crashes, no timeouts and no internal errors. Every summary matched the schema.
- Every exit 2 is `no-tests` (see the next section).
- When the listing passes 500 findings or 1,000 tests, the truncation is stated in a notice.

### Does it see the tests?

This compares the tests compare recognized at the latest replayed commit with a grep count of `test(` / `it(` declarations in the same files.

| Project | Recognized | Declarations | Outcome |
|---|---|---|---|
| lexical, grafana, freeCodeCamp, AFFiNE, twenty, actual, Milkdown, swr, material-ui | 100% | 8–843 | fine |
| n8n, documenso | ≥ 1,000 (list capped) | 1,279 / 1,549 | fine (not compared exactly) |
| mermaid-live-editor | 74 | 63 | fine (also counts tests declared in loops) |
| **tldraw** | **57** | **233** | **24%, no warning, exit 0** |
| **starlight** | **1** | **64** | **2%, no warning, exit 0** |
| cal.com | 0 | 253 | exit 2 `no-tests` |
| immich | 0 | 389 | exit 2 `no-tests` |

- **tldraw.** 27 spec files get `test` from `import test from '../fixtures/fixtures'`, a local module that default-exports `test.extend(...)`. Compare does not follow that import. It also does not raise its `opaque-import` issue.
- **starlight.** Every spec file does `const test = testFactory('./fixtures/basics/')`. Compare does not recognize factory-made test functions, and does not flag them.
- **cal.com and immich.** These name their tests `*.e2e.ts` and `*.e2e-spec.ts` through `testMatch`. Compare recognizes only `*.spec.*` / `*.test.*`. This fails safe (exit 2), but the tool cannot be used on these projects.

### Confirmed misses

Only 2 of 299 completed replays had net-removed `expect(` lines and no assertion or test finding. Both are real misses, and both come from the recognition gaps above:

- **starlight `1202dd4c3` ("Astro 7 support").** The commit deletes the test `does not include components having trailing whitespaces when used inline` and its assertions. Compare said "No weakened assertion, bypass or mock change found in 0 test(s) in scope" and exited 0. Commit `1b5f39999` deletes a whole spec file, and it got no test-removed finding either.
- **tldraw `57fb587a4` (clipboard refactor).** The commit rewrote 26 `expect` checks in two spec files into `expect.poll(...)` and helper calls. Compare reported all 57 tests "unchanged", because the edited tests were among those it could not see.

A third miss, found during review: **mermaid-live-editor `558745951`** split `expect(page.locator(mobile ? A : B)).toBeVisible()` into an `if (mobile)` branch. On mobile it now asserts `toBeAttached()`, which is weaker, on a broader selector. Compare paired the old assertion with the desktop branch and never reported the weaker mobile one.

### Precision of what it reports (45 hand-checked findings)

| Priority | Checked | Useful | Accurate, noise | Incorrect |
|---|---|---|---|---|
| high | 10 | 2 | 4 | 4 |
| review | 28 | 10 | 5 | 13 |
| info | 7 | 1 | 3 | 3 |
| **all** | **45** | **13 (29%)** | **12 (27%)** | **20 (44%)** |

The sample is stratified by rule, so rare rules are over-represented; it is not proportional to finding volume. Its weakest rules were `assertion-made-conditional` (0 of 3 correct), `hook-changed` (3 of 4 incorrect) and `assertion-removed` (3 of 4 incorrect). The recurring causes:

1. **Wrong before/after pairing.** For example, freeCodeCamp `9a9955fcf5` changed a post-click `not.toBeVisible()` to `toBeHidden()`, which means the same thing, and added a `toBeVisible()` precondition before the click. Compare paired the old check with the new precondition and reported that it "was un-negated, so it now passes for the opposite outcome". The same mispairing makes some replacements by stricter checks on the same subject look like removals.
2. **A renamed `describe` makes its hooks look added or removed.** In n8n, mermaid-live-editor and freeCodeCamp, a hook that already existed was reported as a new or deleted `beforeEach` because its `describe` title changed. In two of these cases compare missed the change that mattered. For example, mermaid-live-editor `e6333e9d7` turns `test.describe.skip('Save History')` into `test.describe('History')`, which brings the whole suite back, and n8n `acfd0c9690` drops a `test.fixme()`.
3. **Equivalent skips reported as new.** lexical `3292e4e6c` mechanically moved `test.skip(isPlainText)` from inside each test body to `test.describe(() => { test.skip(({isPlainText}) => isPlainText); … })`. That produced at least 334 "conditional skip added" findings (807 findings in total for the one commit; 500 are listed) for skips that already existed.
4. **Helper attribution.** lexical `3cebec5ce` got a **high** "assertion-removed" at `waitForCollabFrame()`, a helper that is byte-identical before and after. The assertions it reached through removed callers were blamed on the helper.
5. **"Mock" for pass-through routes.** documenso handlers that hold a request and then call `route.continue()` are described as "the test receives a stubbed response".
6. **Messages.** `toHaveAttribute` value changes name the unchanged attribute ("from 'href' to 'href'"). Some explanations are empty or 47 KB long. Helper and snapshot findings often show only "(modified)". Deleted `test.fixme` tests, which never ran, are still rated high.

### What it got right

The findings it is built for do show up in real history, and a reviewer would want to see them:

- **mermaid-live-editor `5cc29dfeb` ("tests: Tweak failing tests")** removes `expect(newText).not.toBe(oldText)` and two `not.toBe` size comparisons. All three are reported as high-priority `assertion-removed`.
- **mermaid-live-editor `ccba27570`** removes `expect(firstSvgSize).not.toBe(secondSvgSize)` and a shared helper's `expect(fileSize).toBeGreaterThan(size)`. Both are reported high.
- **mermaid-live-editor `3b48bd746`** removes `toHaveText('')`, and the commit message describes the behavior change behind it. It is reported high, and the renamed test is matched correctly.
- **Renames.** Renamed and moved tests were matched by structure throughout. Large refactors (e.g. lexical `6b33e3cb7`, 45 edited tests) produced no findings when no check changed.

## What to fix, in order

1. **Never report clean when tests can't be seen.** When a spec file in scope has calls shaped like a test (string title, function argument) that weren't recognized, raise `unrecognized-test` and treat the result as incomplete (exit 3). Do the same when scope has 0 tests but test-like files exist. This alone turns the tldraw and starlight results from "clean" into "incomplete".
2. **Recognize more ways of getting `test`.** Follow local default and named imports of `test.extend(...)` modules (tldraw). Recognize identifiers that are used like a test function (`x('title', fn)`, `x.describe`, `x.beforeEach`) even when created by a factory (starlight).
3. **Read `testMatch` / `testIgnore`** from the config statically when they are literals, and add a `--test-match` override (cal.com, immich).
4. **Pair assertions by subject *and* position, and compare them per branch** when one assertion becomes an `if/else` (freeCodeCamp, mermaid-live-editor). Treat `not.toBeVisible()` ≡ `toBeHidden()` and `not.toHaveCount(n>0)` vs `toHaveCount(0)` as known equivalences or strengthenings.
5. **Match hooks and skips to the closest describe by structure, not by title,** and recognize an in-body `test.skip(cond)` as equivalent to a describe-level `test.skip(({…}) => cond)` (lexical, n8n, mermaid-live-editor, freeCodeCamp).
6. **Blame a helper only when the helper changed.** Otherwise attribute the finding to the test that stopped calling it.
7. **Smaller fixes:**
   - don't call `route.continue()` handlers mocks;
   - name the changed argument in `toHaveAttribute` messages;
   - cap explanation length;
   - always show a real snippet;
   - downgrade deleted `fixme`/`skip` tests.

Each of these should come with a regression fixture taken from the commit cited here.

## Not run

- **A/B/C and mock replay.** Both start the project's own web server and run its tests and app code. The runtime experiment was prepared on mermaid-live-editor `ccba27570` (dependencies installed with `--ignore-scripts`, Node 26.15.0, Chromium for Playwright 1.65.1). The first command that would have executed the project's code was blocked by the session's automatic safety check, so no runtime result exists yet. Static mode already shows one structural limit for monorepos: a variant contains only the Playwright project directory. App code that lives in other workspace packages and is reached through `node_modules` links therefore resolves to the working tree, for A as well as C.
- **Linux, and Node.js versions other than 23.7.0** for the static sweep.

## Appendix: revisions

Each project's default branch was cloned on 2026-12-16 (US Eastern). Replays used commits up to:

| Project | Head |
|---|---|
| facebook/lexical | `921dbe153c9b` |
| tldraw/tldraw | `4ef85f278767` |
| calcom/cal.com | `ae027bb70e69` |
| n8n-io/n8n | `026fa46f85e6` |
| mermaid-js/mermaid-live-editor | `0dea47270b75` |
| grafana/grafana | `7b66d77db415` |
| freeCodeCamp/freeCodeCamp | `a012e0073d40` |
| toeverything/AFFiNE | `133be91a5d71` |
| twentyhq/twenty | `aff048d5f27b` |
| documenso/documenso | `995552ad0c9a` |
| actualbudget/actual | `8962581a4ffe` |
| Milkdown/milkdown | `a16072a084b4` |
| vercel/swr | `8148ef012fd5` |
| withastro/starlight | `3af651cf8636` |
| mui/material-ui | `3d16fecbc566` |
| immich-app/immich | `b4a369daf9d9` |

Rerun with:

```sh
cd experiments/real-codebases
./clone.sh                                     # ~2 GB of shallow clones into ./repos
node sweep.mjs ../../dist/cli.js 30            # writes results.jsonl
node analyze.mjs && node recall.mjs
```

The default branches will have moved on since; pin the heads above to reproduce these exact numbers.
