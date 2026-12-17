# pw-audit compare: implementation plan

> For agentic workers: implement task by task. Each task ends green (typecheck, unit tests, and the integration tests it names) and with a commit.

**Goal:** Add `pw-audit compare`. It answers one question for a reviewer: when a change turns a failing test green, did the app start meeting the original expectation, did the test change what it accepts, or did a mock supply the missing behavior?

**Architecture:**

- A new `src/compare/` package builds one change inventory from Git. It reads immutable blobs, plus a frozen working tree held as a temporary Git tree.
- It runs static rules over the existing TypeScript AST machinery.
- It drives the existing TrialRunner over three disposable variants:
  - A: base app, base tests;
  - B: head app, head tests;
  - C: head app, base tests.
- Optional mock-removal experiments run under OS-enforced loopback-only containment.
- Outputs follow the existing conventions: a summary on stdout, `summary.json`, an offline `report.html` and `latest.json`.

**Tech stack:** TypeScript 6 (Node type stripping), the `typescript` compiler API, Git CLI ≥ 2.30 through an argument array, `@playwright/test` from the project, Ajv 2020.

**Spec:** the "StillGreen implementation brief for Claude Code" from the 2026-12-16 session. Its five features, command contract, exit table, acceptance table and delivery order are binding.

## Baseline (before any edit, `feature/compare` from `master` 9c35f84)

| Check | Result |
|---|---|
| `npm run build` | ok |
| `npm run typecheck` | 0 errors |
| `npm run test:unit` | 49/49 pass, 0 skipped |
| `npm run test:integration` | 39/39 pass, 0 skipped |

No pre-existing failures.

## Map of what exists, and what compare reuses

| Concern | Existing file | Reuse in compare |
|---|---|---|
| CLI parsing and exit precedence | `src/cli.ts`, `src/types.ts` (`EXIT`) | New `compare` case; same 2 > 1 > 3 > 0 |
| Test discovery (AST) | `src/analysis/scanner.ts` (bindings, describe/test walk) | Binding detection extracted to `src/analysis/bindings.ts` and shared |
| Parsing and relative modules | `src/analysis/modules.ts` | `parseSource`, `resolveRelativeModule`-style resolution against snapshots |
| Snapshotting and copies | `src/workspace/copy.ts` | `linkNodeModules`, `removeTree`, `isExcluded` |
| Instrumentation and replay edits | `src/analysis/rewrite.ts` | Same line-preserving technique for route registrations |
| Trials (fresh copy per run, own port, watchdog) | `src/audit/trials.ts`, `src/runner/*` | TrialRunner gains a snapshot source, a command prefix (containment) and `use` overrides |
| Attempt interpretation | `src/audit/attempt.ts` | Unchanged; compare maps `Attempt` into variant runs |
| Verdict style and infra failures | `src/audit/classify.ts` | `INFRA_FAILURE`, `describeFailure` reused |
| Approvals | `src/audit/approvals.ts` | Same file, new `compare` array; `approvals` format untouched |
| Summary, report, schema | `src/audit/summary.ts`, `src/report/*`, `schema/` | `writeAtomic`, styles, `esc`/`href`; a separate compare schema |

## Decisions and deviations (documented in the README and the guides)

1. **Approvals.** Compare approvals live in the same `pw-audit.approvals.json` under a new `compare` array:
   - **Binding.** Each approval is bound to `rule`, `project`, `file`, `test` (title path) and `change` (a digest of both sides, including helper or mock content). It needs a `reason` of at least 10 characters.
   - **Source.** `--approvals base` is the default (trusted base). `--approvals head` is opt-in.
   - **What they never clear.** The existing `approvals` array keeps its format and meaning.
2. **New flags:**
   - `--max-tests <n>` (default 20) caps runtime verification. Tests over the cap are listed as omitted.
   - `--merge-base`, `--static`, `--strict`, `--replay-mocks`, `--mock-origin <origin|self>` (repeatable).
   - `--test-support <path>` (repeatable).
   - `--approvals base|head`.
3. **C overlay test roots.** The test roots are:
   - every directory in scope (a file's directory for file scopes);
   - the Playwright `testDir` when it is a literal subdirectory;
   - every `--test-support` path.

   Relative imports of base specs that resolve outside the roots and differ between base and head are conflicts: the affected C runs are inconclusive. A root equal to the project root is ambiguous ownership.
4. **Dependencies.** Compare uses only the project's installed `node_modules`. If `package.json`, a lockfile or the Playwright config differs between base and head:
   - A is inconclusive, because the installed dependencies match head;
   - C is inconclusive for a config change and carries a notice for a dependency change.
5. **Containment for mock removal.** On macOS, use `sandbox-exec` with a profile that denies outbound network except loopback. On Linux, use `unshare -rn` when the kernel allows it. Otherwise use the current environment.

   Whichever is chosen is proved by a probe: a TCP connect to 192.0.2.1:9 (TEST-NET-1, reserved, never routed) must fail at once inside the wrapper. If no wrapper passes, the experiment is refused (incomplete).

   Inside the experiment, a catch-all route aborts every non-allowed origin, and service workers are blocked.
6. **Project subdirectories.** The Playwright project may be a subdirectory of the Git repository. Paths in the inventory are project-relative. Git paths are mapped with the repo prefix.

## File structure

```
src/analysis/bindings.ts        Playwright test/expect bindings (extracted from scanner, shared)
src/compare/types.ts            compare data model (serialized into CompareSummary)
src/compare/git.ts              safe git runner, refs, merge-base, ls-tree, cat-file, frozen worktree, rename diff
src/compare/revisions.ts        resolve base/head/effective base → Revision {kind, commit, tree, files, read()}
src/compare/inventory.ts        scope matching, file changes, file roles, exclusions
src/compare/canonical.ts        comment/format-insensitive canonical text of AST nodes
src/compare/testmodel.ts        per-file model: suites, tests, hooks, modifiers, assertions, routes, returns, catches, helper calls
src/compare/matching.ts         test identity matching across revisions (path/rename + title path, then structure)
src/compare/assertions.ts       assertion alignment and removal/weakening rules
src/compare/bypass.ts           skip/only/fixme/fail/early return/swallowed failure/discovery rules
src/compare/mocks.ts            route detection, eligibility, instrumentation and disable edits
src/compare/static.ts           orchestrates the static pass → pairs, findings, review items, mock candidates
src/compare/variants.ts         A/B/C manifests (origin + hash per file), conflicts, materialization
src/compare/verdicts.ts         pure A/B/C matrix + failure identity
src/compare/containment.ts      network containment detection and probe
src/compare/runtime.ts          lists, runs per variant, mock experiments, budget/caps
src/compare/approvals.ts        compare approvals: load (base/head), match, new/invalidated/stale
src/compare/summary.ts          CompareSummaryBuilder, exit code, headline
src/commands/compare.ts         CLI command: validation, signals, persistence, output
src/report/compare-html.ts      offline report (A/B/C side by side, synced playback)
src/report/compare-text.ts      terminal summary
schema/compare-summary.schema.json
test/unit/compare-*.test.ts     rules, matching, git safety, verdict matrix, approvals, schema
test/integration/compare.test.ts  acceptance table on temporary Git repositories
test/fixtures/compare/           Playwright checkout fixture with a resettable fake backend
examples/compare-demo/ + scripts/compare-demo.sh   reproducible demo
examples/ci/pw-audit-compare.yml  read-only Actions example
```

## Review focus (inputs the brief implies but rarely names)

1. **Paths with spaces, Unicode or a leading dash, and renamed files.** Expect literal pathspecs, NUL parsing, and no option injection. Owned by `git.ts`. Tested by a unit test on a temp repo named `sp ace/ü -x.spec.ts`.
2. **A dirty worktree with staged and unstaged edits to the same file, plus untracked files.** Head must be the on-disk bytes. Index, status and objects must be unchanged. Owned by `git.ts`. Tested by asserting `git status` bytes, the index hash and the object count before and after.
3. **Hostile strings in titles, messages and snippets** (`</script>`, `<img onerror>`). They must be escaped in the HTML and appear verbatim in the JSON. Owned by `compare-html.ts`. Tested by a unit test.
4. **Interruption mid-run.** SIGINT must give a partial summary with exit 3 and no live processes or temp copies. Owned by `commands/compare.ts`. Tested by an integration test.
5. **A head that removes a test while its file stays.** A must pass, B must be "removed" and must not count as incomplete, and C must run. Owned by `verdicts.ts`. Tested in the unit matrix and the acceptance suite.

## Tasks

### Task 1: Inputs, Git snapshots, identity matching, compare CLI and schema skeleton

- **Bindings.** Extract `playwrightBindings(sourceFile)` from `scanSource` into `bindings.ts`. The existing scanner tests must stay green.
- **`git.ts`.** `runGit(args, opts)` with:
  - an argument array and `GIT_OPTIONAL_LOCKS=0`;
  - `-c core.fsmonitor=false -c core.quotepath=false`;
  - `--no-ext-diff --no-textconv` where diffs apply;
  - `--literal-pathspecs`.

  Functions: `resolveCommit`, `mergeBase` (`missing-merge-base` / `shallow-history`), `listTree`, `readBlobs` (cat-file --batch), `freezeWorktree` (temp index + `GIT_OBJECT_DIRECTORY` with the repo's objects as alternates, `hash-object --no-filters`), `diffTrees` (-M, -z).
- **`revisions.ts`, `inventory.ts`.** Scope matching against both sides, and an error when a filter matches nothing on either side.
- **`testmodel.ts`, `matching.ts`.**
- **CLI.** `compare` with option validation. `--static` runs this task's pipeline end to end and writes the JSON, `summary.json` and a minimal report.
- **Tests:**
  - unit `compare-git.test.ts`: refs, merge-base errors, spaces/Unicode, a dirty-tree freeze leaves the repo untouched, renames;
  - unit `compare-matching.test.ts`: title edit by structure, rename, duplicate titles, dynamic titles, formatting-only;
  - integration `compare.test.ts`: invalid ref → 2, missing merge base → 2, empty scope → 2.

### Task 2: Assertion and bypass rules

Use `assertions.ts` and `bypass.ts`, with findings that carry an id, rule, priority, confidence, before/after spans, affected tests, explanation and next action. Rows to implement:

| Change | Rule | Priority |
|---|---|---|
| Assertion removed, no plausible replacement | `assertion-removed` | high |
| Exact equality becomes containment, same literal (`toBe`/`toEqual`/`toHaveText` → `toContain`/`toContainText`) | `assertion-relaxed` | high |
| Exact number becomes a bound that admits it (including `toHaveCount(n)` vs `await x.count()`) | `bound-relaxed` | high |
| Literal changed | `expected-value-changed` | review |
| Locator, negation, regex, snapshot, hard/soft or timeout changed | `assertion-changed` with a precise reason | review |
| Not awaited, made conditional, or a replacement that cannot be verified | separate review reasons | review |
| Whole test deleted | `test-removed`, counting its assertions once | high |
| Helper or hook edits | one finding per edited helper or hook, listing affected tests | — |
| Unconditional skip/fixme, `.only`, unreachable checks, a definitely suppressed failure | bypass rules | high |
| Conditional skip, `test.fail`, uncertain branches, config or filter changes | bypass rules | review |

These must produce no finding: a rethrow, a failing fallback, a `finally` cleanup, a return after all checks, formatting changes, renames, stronger assertions, and soft mode alone.

Tests: unit `compare-assertions.test.ts` and `compare-bypass.test.ts`, one positive and one negative fixture per row.

### Task 3: A/B/C overlays, runs and verdicts

- **`variants.ts`:**
  - manifests (each file's path, origin and blob hash);
  - C = head minus the test roots, plus the base test roots;
  - conflict detection: shared imports, lockfile, config, ownership;
  - materialization from blobs plus linked `node_modules`.
- **`trials.ts`.** Add a `snapshotSource` option.
- **`verdicts.ts`.** Implement the brief's matrix:
  - repeated failures must match (same file, line and category);
  - flakes, setup errors, discovery failures and timeouts are never confirmed;
  - B "removed" comes from the static inventory; unexpected discovery loss is incomplete.
- **`runtime.ts`:**
  - list each variant;
  - run each test twice per variant;
  - reuse C = B when the manifests are identical, and A = B likewise;
  - predicted run count before execution;
  - `--max-tests` cap and budget.
- **Tests:**
  - unit `compare-verdicts.test.ts`: every matrix row plus flaky/inconclusive;
  - integration acceptance rows 1–4, row 11 (helper/snapshot provenance), row 12 (app-only regression), row 13 (flaky, incompatible deps, budget).

### Task 4: Mock replay under containment

- **`mocks.ts`:**
  - eligibility: directly awaited `page.route` / `context.route`, a static URL and a self-contained `fulfill` handler;
  - every other case is a review item with a reason;
  - instrumented edit: a hit marker with method and path;
  - disable edit: a pass-through route on the same pattern, which logs the method, path, origin and status the local service returned; plus a catch-all that aborts disallowed origins.
- **`containment.ts`.** The probe.
- **Runtime:**
  - 2 baselines + 1 instrumented run + 2 replays, all under containment;
  - verdicts: `confirmed_dependency`, `no_dependency_observed`, `unused`, `inconclusive`, `refused`.
- **Tests:** integration rows 6–8. The external-destination row asserts no outbound contact and exit 3.

### Task 5: Reports, approvals, strict CI, examples, docs, demo, full suite

- **`approvals.ts`:** base/head source; new, invalidated and stale approvals; approvals never clear errors, incompleteness or a failing B.
- **Strict exit and the full exit computation.**
- **`compare-html.ts`.** A/B/C side by side with synced playback, plus mock original-vs-disabled runs. Untrusted text escaped and redacted.
- **Schema validation of every summary.** Add `examples/compare/*.json`, validated in a unit test.
- **CI and demo.** `examples/ci/pw-audit-compare.yml` (fetch-depth 0, trusted auditor build from base, `contents: read`, no secrets, no upload) and the demo script.
- **Docs.** README section, guides (explain findings, never rewrite or approve), `docs/verification.md`.
- **Remaining integration rows:** 5 (approval clears only its finding), 9 (each bypass, strict 1), 10 (no false positives), 14 (errors exit 2). Also spaces/Unicode, a dirty worktree, stale approvals, hostile strings, signal cleanup, a repo-unchanged proof, the Python wrapper, and JSON stdout.
- **Full suite run.** Record the counts.
