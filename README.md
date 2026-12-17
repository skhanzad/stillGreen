# stillgreen · `pw-audit`

**Does this passing Playwright test still pass when you remove the code that fixes the app during the test?**

`pw-audit` finds statements in Playwright tests that change the page from inside the browser, such as a `page.evaluate` that attaches a missing click handler, overwrites a function or flips a flag. It runs each test twice exactly as written, then twice with only that statement replaced by a no-op. If the test passed as written and fails without the patch, the passing result depends on the patch. You get the file and line, the failure line, both screen recordings, and an offline report that plays them side by side.

<p align="center">
  <img src="docs/demo/pw-audit-demo.gif" alt="Side-by-side recordings: left, the test as written passes twice; right, with line 14 replaced by a no-op, the dropdown never opens and the test fails at line 20 twice. Stamp: confirmed dependency, exit 1." width="900">
</p>

It runs locally and gives the same answer every time:

- No model calls, no API keys, no telemetry, no uploads.
- The same exit codes and the same JSON whether you run it from a terminal, CI, [Claude Code](docs/guides/claude-code.md) or the [OpenAI Codex CLI](docs/guides/codex.md).

A second command, [`pw-audit compare`](#before-and-after-pw-audit-compare), checks a change rather than a test: did a pull request turn a failing check green by fixing the app, by changing what the test accepts, or by mocking the missing behavior?

---

## The 60-second story

After a header refactor, the checkout's shipping dropdown broke: its script looks for `#shipping-btn`, but the button is now `#shipping-toggle`. Someone kept CI green with a "temporary" fix in the test itself:

```ts
test('checkout opens dropdown', async ({ page }) => {
  await page.goto('/checkout/broken');
  // …
  // TODO(checkout): remove once the dropdown is "less flaky"
  await page.evaluate(() => {                                   // line 14
    const list = document.querySelector<HTMLElement>('#shipping-options')!;
    document.querySelector('#shipping-toggle')!.addEventListener('click', () => (list.hidden = false));
  });

  await toggle.click();
  await expect(options).toBeVisible();                          // line 20
  await options.getByRole('option', { name: /Express/ }).click();
  await expect(page.getByTestId('order-total')).toHaveText('$46.99');
});
```

Every test passes, so the suite looks fine:

```text
$ npx playwright test
  ✓  [chromium] › tests/mock.spec.ts:7:1 › checkout shows promotional express rate (497ms)
  ✓  [chromium] › tests/clean.spec.ts:5:1 › checkout selects overnight shipping (498ms)
  ✓  [chromium] › tests/dropdown-fixed.spec.ts:6:1 › checkout opens dropdown (fixed build) (533ms)
  ✓  [chromium] › tests/dropdown.spec.ts:6:1 › checkout opens dropdown (536ms)
  4 passed (1.3s)
```

The audit shows that one of those passes depends on the patch:

```text
$ npm run --silent audit:e2e -- audit tests --project chromium; echo "exit $?"
pw-audit 0.1.0 · exit 1 (confirmed dependency)
1 passing test depends on a browser-side patch (tests/dropdown.spec.ts:14).

✖ CONFIRMED DEPENDENCY  dropdown-1  tests/dropdown.spec.ts:14  injected-event-handler
  test      checkout opens dropdown  [chromium]
  baseline  passed, passed
  replay    failed, failed  → getByRole('listbox', { name: 'Shipping options' }) did not become visible at line 20 (waited 3000ms)
  why       Baseline passed twice. With line 14 removed, the test failed twice at the same assertion or action (line 20).
  evidence  baseline video: .pw-audit/runs/20261217T004252Z-30d0a1/test-tests-dropdown-L6/baseline-1/video.webm
            replay video: .pw-audit/runs/20261217T004252Z-30d0a1/dropdown-1/replay-1/video.webm

✔ NO DEPENDENCY OBSERVED  dropdown-fixed-1  tests/dropdown-fixed.spec.ts:14  injected-event-handler
  test      checkout opens dropdown (fixed build)  [chromium]
  baseline  passed, passed
  replay    passed, passed
  why       The test still passed twice with the statement removed.

Listed for review (not replayed, not accusations):
  • review       tests/mock.spec.ts:8  network-mock: Network mock: an intentional test double is likely. …

coverage  4 test(s) · 2 candidate(s) · 2 evaluated · 0 omitted · 1 review · 11 Playwright runs · 18.4s
report    .pw-audit/runs/20261217T004252Z-30d0a1/report.html
exit 1
```

The demo includes three controls:

- **Fixed build** (`dropdown-fixed.spec.ts`): the *same* patch on the repaired page is cleared as "no dependency observed".
- **Clean test** (`clean.spec.ts`): no patch, so there is nothing to replay.
- **Network mock** (`mock.spec.ts`): listed for review but never replayed, and never called a dependency.

Full transcript: [docs/demo/transcript.txt](docs/demo/transcript.txt).

### The offline report

`report.html` is a single self-contained case file with no network requests:

- the two recordings, with linked playback (play both, ¼× and ½× speed, a scrubber, and "jump both to line N");
- the frames at the decisive moment;
- the source with the removed statement struck through and the failure marked;
- the exact replay diff and every run's trace and log;
- a ready-to-paste approval if the patch is an intentional fixture.

![Report: confirmed-dependency stamp, summary strip, and the baseline vs replay exhibits paused at line 20: Express selected on the left, "Choose a speed" on the right](docs/demo/report.png)

![Report: source with lines 14–17 struck through and a red note under line 20; the one-statement replay diff](docs/demo/report-evidence.png)

---

## Quickstart

**Requirements:**

- Node.js ≥ 22.12.
- A Playwright project with `@playwright/test` installed and Chromium downloaded (`npx playwright install chromium`).
- macOS (tested) or Linux (supported, not yet tested; see [limitations](#coverage-and-limitations)).

pw-audit uses *your* project's Playwright and never downloads anything.

```sh
# npm (recommended: pins the auditor with the project)
npm install --save-dev stillgreen
npm pkg set scripts.audit:e2e="pw-audit"

npm run --silent audit:e2e -- scan tests/                      # static: what would be audited (no browser)
npm run --silent audit:e2e -- audit tests/checkout.spec.ts --project chromium; echo "exit $?"
npm run --silent audit:e2e -- report --open                   # open the latest offline report (opt-in)
```

```sh
# Python environments: a thin launcher around the same CLI (still needs Node.js on PATH)
pipx install stillgreen        # or: uv tool install stillgreen / pip install stillgreen
pw-audit audit tests/checkout.spec.ts --project chromium
```

> **Release status:** the 0.1.0 npm tarball and Python wheel build and pass local install checks. Live checks with Claude Code (Max subscription) and the Codex CLI (Sign in with ChatGPT) both completed the demo audit on the same build without editing the project. Linux and Node 22 have not been tested yet. Details are in [docs/verification.md](docs/verification.md). The packages are not on the public registries yet, so install from a checkout (below).

**Try the demo from a checkout:**

```sh
git clone <this repo> stillgreen && cd stillgreen
npm ci && npm run build
cd examples/checkout-demo && npm ci && npx playwright install chromium
npx playwright test                                                 # 4 passed
npm run --silent audit:e2e -- audit tests --project chromium; echo "exit $?"   # exit 1
```

---

## How it works

```text
             ┌──────────── static (TypeScript AST, no browser) ────────────┐
 spec files ─▶ find tests · classify page.evaluate statements · fingerprint  │──▶ candidates, review items
             └─────────────────────────────────────────────────────────────┘
                      │ one pristine snapshot of the working tree, cloned per run
                      ▼
 per test:   baseline ×2 (unchanged)  ──▶  instrumented ×1 (proves the statement executed)
 per patch:  replay ×2 (only that statement → no-op, line numbers preserved)
                      │ recordings · traces · step timeline · failure location
                      ▼
 classify:   confirmed_dependency | no_dependency_observed | inconclusive | not_evaluated
                      ▼
 summary.json (schema-validated) · report.html (offline) · exit code
```

- **Strict rules.** A dependency is *confirmed* only when all of these hold:
  - both baselines pass;
  - the instrumented run proves the statement executed;
  - both replays reach the no-op;
  - both replays fail at the *same* action or assertion line, downstream of the patch.

  Anything weaker is **inconclusive** (exit 3), never "clean". A flaky baseline, a crash before the patch, a timeout or an infrastructure error all count as inconclusive.
- **Isolation.** Every run uses a disposable copy of the working tree:
  - The copy leaves out secrets, VCS data and earlier artifacts.
  - `node_modules` is a real directory of links to your packages, so dev-server caches such as `.vite` land in the copy.
  - Each run gets a free port (`PW_AUDIT_PORT`) and its own web server. `reuseExistingServer` is forced off, so a running dev server is never audited by mistake.
  - Each run uses `--workers=1 --retries=0 --repeat-each=1`, which beats project-level settings, and records video and trace.
  - A wall-clock limit kills the whole process tree. An orphan watchdog stops a run if pw-audit itself is killed.

  Your files are never edited.
- **Clean environment.** Playwright runs with an environment allowlist. Provider credentials (`ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*` …) are always removed. Any other secret-shaped variable is removed unless you pass `--pass-env NAME`.

### Verdicts and exit codes

| Exit | Status | Meaning |
| --- | --- | --- |
| `0` | clean | The audit was complete and found no unapproved dependency. |
| `1` | confirmed_dependency | At least one passing test fails without its browser-side patch, and no approval covers it. |
| `2` | error | Configuration or execution error: bad path, no Playwright, missing browser, invalid approvals, several projects without `--project`, … |
| `3` | incomplete | Something was inconclusive, omitted (budget, `--max-candidates`, Ctrl-C), unsupported or missing evidence. |

When several apply, precedence is **2 > 1 > 3 > 0**. `npm run` and `npx` pass the code through unchanged.

### CLI

```text
pw-audit scan <spec...> [--json]
pw-audit audit <spec...> [--project <name>] [--grep <text>] [--config <file>]
                         [--run-timeout <s>=120] [--budget <s>=900] [--max-candidates <n>=10]
                         [--output-dir <dir>=.pw-audit] [--pass-env <NAME>]... [--json] [--quiet]
pw-audit compare <path...> --base <ref> [--head <ref>] [--merge-base] [--static] [--strict]
                           [--project <name>] [--grep <text>] [--config <file>] [--max-tests <n>=20]
                           [--test-support <path>]... [--approvals base|head]
                           [--replay-mocks --mock-origin self|<loopback origin>...] [--max-candidates <n>=10]
                           [--run-timeout <s>=120] [--budget <s>=1800] [--pass-env <NAME>]... [--json] [--quiet]
pw-audit report [--compare] [--open] [--output-dir <dir>] [--json]
pw-audit init --agent claude|codex|both [--write]
```

`--json` prints exactly one JSON document on stdout; progress goes to stderr. Every audit writes `summary.json` and `report.html` under `.pw-audit/runs/<run-id>/`. `.pw-audit/latest.json` points to the newest run, and `.pw-audit/.gitignore` keeps all of it out of git. The summary follows [`schema/audit-summary.schema.json`](schema/audit-summary.schema.json) (JSON Schema 2020-12, also exported as `stillgreen/schema.json`).

---

## Before and after: `pw-audit compare`

A checkout change turns a failing test green. `compare` tells you why, from Git and real Playwright runs, without touching your checkout:

```sh
pw-audit compare tests/ --base origin/main                      # static rules + before/after verification
pw-audit compare tests/ --base origin/main --static             # read files only; nothing is executed
pw-audit compare tests/ --base origin/main --replay-mocks --mock-origin self   # also test network mocks
```

<p align="center">
  <img src="docs/demo/compare-report.png" alt="Compare report: stamp 'original check fails on head' for 'shows the order total'. A (base app, base test) shows Total $22.00 and passes; B (head app, head test) shows $23.00 and passes; C (head app, base test) shows $23.00 and fails at line 6. Below, a confirmed mock dependency: with page.route('**/api/payment') removed, the local service answered 503 and the test failed at line 12 in both replays." width="900">
</p>

**1. Static rules (Git only).** pw-audit reads the base and head revisions of every test in scope, from Git objects; it never checks out, stashes, resets, edits the index or fetches. Tests are matched across renames, moves and title edits by structure. It then reports what changed in what each test accepts:

- removed, relaxed (`toHaveText` → `toContainText`, `toHaveCount(3)` → `not.toHaveCount(0)`), negated, made conditional or un-awaited assertions; changed expected values;
- bypasses: `skip`, `fixme`, `only` (naming every excluded test), `test.fail`, deleted tests and files, an early `return` before the checks, a `catch` that swallows assertion failures;
- changed shared helpers, hooks, snapshots and Playwright config (retries, filters), each reported once with the tests it reaches;
- added or changed network mocks.

Rethrows, formatting, renames and stronger assertions are not findings. Static findings describe the edit; they are not runtime results and never accusations.

**2. Before/after verification (A/B/C).** For each selected test (ranked, `--max-tests` 20), three disposable inputs are written from Git objects, and each runs twice with one worker, no retries and its own port and server:

| Variant | Application | Tests | Question |
| --- | --- | --- | --- |
| A | base | base | Did the original check pass before? |
| B | head | head | Does the head suite pass? |
| C | head | base test tree (helpers, fixtures, snapshots too) | Does the **original** check still pass on the new app? |

| A | B | C | Result |
| --- | --- | --- | --- |
| pass | pass | same failure twice | **regression hidden**: the app no longer meets the original check and the edited suite does not notice (exit 1) |
| same failure twice | pass | same failure as A | **persistent failure**: the old requirement is still unmet (exit 1) |
| fail | pass | pass | **original check now passes**: a real fix (exit 0) |
| pass | pass | pass | **original check still passes**; static findings still apply (exit 0) |
| any | fails twice | any | **head test fails**, reported separately, never approvable (exit 1) |
| pass | removed or skipped | fails | **removed, and the original fails** (exit 1) |

Identical snapshots share runs (for example C = B when the tests did not change). Flaky, timed-out, infrastructure-failed, undiscoverable or budget-limited results are **inconclusive** (exit 3), never clean. A is not run when dependencies changed, and C is not run when the Playwright config changed or a shared file's ownership is unclear (`--test-support <path>` resolves that); each says why.

**3. Mock replay (opt-in).** With `--replay-mocks`, each supported `page.route` / `context.route` registration (directly awaited, literal URL, self-contained `fulfill` handler) is tested: the unchanged test twice, one instrumented run proving the mock fulfilled the request, then two runs with only that registration removed, line numbers kept. Requests then go to a local service you allow: `--mock-origin self` (the app Playwright starts for the run) or an explicit `http://127.0.0.1:<port>`.

- **Containment is enforced, not assumed.** Every mock run executes under an OS-level launcher that denies all outbound network except loopback (macOS `sandbox-exec`; Linux user + network namespace via `unshare`). A probe must show loopback works and an outbound connection is refused at once. Otherwise the experiment is **refused** with the reason; nothing falls back to an uncontained run.
- The released request is fetched with redirects disabled; a redirect or request to any origin outside the allow-list is blocked and reported. Other traffic may reach only the runner's app and the allowed origins, WebSockets included; service workers are blocked. A mock whose URL names a disallowed origin (`https://api.stripe.com/...`) is refused before anything runs.
- **Confirmed dependency** (exit 1) needs two passing baselines, verified use, the same request reaching the local service in both replays, and two matching failures after its response. Two passing replays mean **no dependency observed**; a mock that fulfilled nothing is **unused**; a blocked, redirected, unreachable or unmatched request is **inconclusive** (exit 3). A dependency is evidence about the test, not proof of a product defect.

**Approvals** for intentional changes live in the same `pw-audit.approvals.json`, in a `compare` array next to the existing audit `approvals` (unchanged). Each entry is bound to the rule, project, file, test title path and a digest of both sides of the change, and needs a reason. The report prints a ready-to-review entry; pw-audit never writes one. By default only approvals in the **base** revision are trusted (`--approvals head` opts in); head-only, invalidated and stale entries are listed. An approval never clears an error, an inconclusive result or a failing head test.

```json
{ "approvals": [], "compare": [
  { "rule": "regression-hidden", "project": "chromium", "file": "tests/checkout.spec.ts",
    "test": "shows the order total", "change": "a1b2c3d4e5f60718",
    "reason": "Pen price rises to $4.00 (pricing review PR-118); the total follows." }
] }
```

**Exit codes** match `audit`, with precedence 2 > 1 > 3 > 0: `0` nothing blocking, `1` an unapproved blocking result (regression hidden, persistent failure, removed-and-failing, head failure, confirmed mock dependency; with `--strict` also unapproved high-priority static findings), `2` invalid CLI, ref, config or approvals, or a fatal runner error, `3` inconclusive or unfinished (budget, `--max-tests`, refused containment).

`--json` prints one document following [`schema/compare-summary.schema.json`](schema/compare-summary.schema.json) (also exported as `stillgreen/compare-schema.json`; examples in [`examples/compare/`](examples/compare/)). Each run writes `summary.json`, the variant manifests and an offline `report.html` with A/B/C (and original vs. mock-removed) recordings in synchronized playback; `pw-audit report --compare` prints its path. The repository's status, index and files are left exactly as they were (tested on every run in the integration suite).

**Demo** (offline, about a minute): `scripts/compare-demo.sh` builds a throwaway repository, shows a pull request whose suite is green, then compare finds the deleted price check, two hidden regressions and the payment mock the test depends on (exit 1), then verifies a real fix (exit 0). Transcript: [docs/demo/compare-transcript.txt](docs/demo/compare-transcript.txt).

---

## Use it from Claude Code or Codex (your existing subscription)

pw-audit needs no MCP server, no API key and no second model. Your agent session runs the same local command you would type yourself:

```sh
npx --no-install pw-audit init --agent both            # preview
npx --no-install pw-audit init --agent both --write    # append one marked block to CLAUDE.md / AGENTS.md
```

Then start a **fresh** session (in a shell without `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and paste:

> Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests.

- **Claude Code** with a Claude Pro/Max subscription: [docs/guides/claude-code.md](docs/guides/claude-code.md). Covers checking `/status` and `claude auth status --text`, declining API-key auth, and permission prompts.
- **OpenAI Codex CLI** with Sign in with ChatGPT: [docs/guides/codex.md](docs/guides/codex.md). Covers `codex login status`, and approving the one command if the sandbox blocks Chromium or localhost.

For a branch or pull request, ask instead: *"Compare tests/ against origin/main with the local auditor. Explain each finding and the A/B/C runs behind it. Do not edit the application, the tests or the approvals file."* The instructions keep the agent to describing what changed and what each run showed; it does not rewrite tests, add approvals, or present refused or inconclusive work as clean.

The instruction block, [`integrations/agent-instructions.md`](integrations/agent-instructions.md), is identical for both agents. `init` never touches global config, and running it again changes nothing; after an upgrade it replaces an unedited older block (a hand-edited one is left alone and reported). It handles `CLAUDE.md` files that import `@AGENTS.md`, so the text is never loaded twice. The instructions are advisory; **enforce the exit code in CI**. Agent usage counts toward your plan's limits. If you hit a limit, run the command yourself and open `report.html`.

## CI

[`examples/ci/pw-audit.yml`](examples/ci/pw-audit.yml) is a local-only GitHub Actions job:

- read-only token and no secrets;
- no agents or model keys;
- no automatic artifact upload;
- the job fails on any nonzero exit code.

[`examples/ci/pw-audit-compare.yml`](examples/ci/pw-audit-compare.yml) runs `compare` on pull requests: full Git history, the auditor built from the trusted base branch (not from the pull request), approvals trusted from the base, no secrets, nothing uploaded, and the job fails on any nonzero exit code.

Run untrusted pull requests only on disposable, isolated runners ([docs/security.md](docs/security.md)).

## Approvals: intentional fixtures

Some patches are deliberate, such as freezing a clock or stubbing a third-party widget. Approve them in `pw-audit.approvals.json`, which is reviewed like code. Each approval is scoped to a file, a test title path and a fingerprint of the normalized statement, so editing the statement voids it. The report prints a ready-to-paste entry for each finding:

```json
{
  "approvals": [
    {
      "file": "tests/dropdown.spec.ts",
      "test": "checkout opens dropdown",
      "fingerprint": "a09cf79b3ba32ea1",
      "reason": "Third-party widget is stubbed in tests; tracked in CHECKOUT-142."
    }
  ]
}
```

An approved dependency is still reported, but it no longer causes exit 1. Approvals that match nothing are listed as stale.

## Coverage and limitations

| Pattern in a test | What pw-audit does |
| --- | --- |
| Standalone `await page.evaluate(...)` that writes to the page: event handlers, function overrides, DOM or state mutation (including `window.cart.items.push(x)`, `Object.freeze(window.flags)`), synthetic events. String bodies and braceless `if`/`else` bodies are supported | **Candidate**: replayed and classified |
| Read-only `page.evaluate` (queries, measurements) | Ignored |
| `page.evaluate` whose result is used, or that is not awaited | **Unsupported** (audit incomplete, exit 3) when it writes. **Review** when its effects are unknown (including functions passed by variable). Ignored only when provably read-only |
| `evaluate`/`$eval`/`evaluateHandle` on locators, handles or frames that write | **Unsupported**: only standalone `page.evaluate` statements are replayed in this version |
| `page.evaluate` in `beforeEach`/`beforeAll` hooks | **Unsupported**: hook patches are not replayed in this version |
| Helper functions that receive `page` (directly or as `{ page }`) | Resolved statically through relative imports. A helper that patches is **unsupported**, and one that cannot be analyzed goes to **review** |
| `page.route` / `context.route` / `routeFromHAR` network mocks | `audit`: **review**, an intentional test double, never replayed. `compare --replay-mocks`: supported forms are replayed under containment; HAR, shared, dynamic, layered and response-transforming routes stay review items, each with the reason |
| `addInitScript` with a function that writes to the page | **Unsupported**: init scripts are not replayed in this version |
| `addInitScript({ path })`, `addScriptTag`/`addStyleTag`, `exposeFunction`/`exposeBinding` | **Review**: not replayed in this version |
| `dispatchEvent`, `{ force: true }` actions | **Review**: they skip actionability checks |
| Custom fixtures (`test.extend`, `./fixtures`, `@/fixtures`) | **Review**. If a fixture module reached through a relative import patches the page, **unsupported** |
| A test Playwright runs but the scanner cannot find (namespace imports such as `pw.test(...)`, generated tests) | **Unsupported** (`unrecognized-test`, exit 3): unanalyzed code is never reported as clean |
| Several tests generated on one source line (parameterized loops) | **Omitted** (exit 3): such a test cannot be addressed by `file:line` |
| Several Playwright projects | `--project` is required; one project per audit |

Other limitations:

- It has been tested on macOS (arm64) with Node 23.7 and 24 LTS, Playwright 1.66 and Chromium. The repository CI is set up for Ubuntu and macOS on Node 22 and 24 but has not run on a hosted runner yet, so Linux and Node 22.12 are expected to work but are not yet verified ([docs/verification.md](docs/verification.md)). Windows is not supported yet, because process-tree supervision uses `ps` and POSIX process groups.
- It finds a dependency only when the test *fails* without the patch. A patch that is masked by other test code, or one whose effect is never asserted, shows up as "no dependency observed".
- It catches accidental and convenient patches, not adversarial ones. Tests are never told whether they are a baseline or a replay. Still, a test written to detect the audit, for example by reading its own source, can evade it.
- Your Playwright config should take the app's port from `PW_AUDIT_PORT`. If it uses a fixed port that is busy, trials cannot start their own server, and the audit reports **inconclusive** rather than testing against whatever is already running.
- A "confirmed dependency" is evidence, not a verdict on intent: it proves neither deliberate cheating nor a product bug.
- The disposable copy is **not a security sandbox**. Audit only projects you trust. (`compare --replay-mocks` adds network containment for its mock runs only; it does not make untrusted code safe to run.)
- `compare` verifies at most `--max-tests` tests and replays at most `--max-candidates` mocks, one Playwright project per run; tests generated in loops cannot be addressed by location and are inconclusive. Mock containment is verified on macOS; the Linux `unshare` path is implemented but has not run on a hosted runner yet. A redirect of an *unmocked* request to another loopback port is not intercepted by Playwright routing; outbound (non-loopback) traffic is blocked by the OS either way.
- **`compare` on real projects (static sweep of 16 open-source repositories, [docs/experiments/2026-12-16-real-codebases.md](docs/experiments/2026-12-16-real-codebases.md)):**
  - **Test discovery.** Tests are recognized only in `*.spec.*` / `*.test.*` files, and only when `test` comes from `@playwright/test` or a recognized `test.extend` in the same file. A `test` that is default-imported from a local fixtures module or made by a factory function is **not seen and not flagged**, so a change to those tests can come out clean. Check the "N test(s) in scope" count against your suite.
  - **Precision.** In a hand-checked sample of findings, 44% were wrong, mostly from mispaired before/after assertions, renamed `describe` blocks, and equivalent skips that were refactored. Treat static findings as pointers for review, not as verdicts.

## Security and privacy

The short version:

- It runs locally, with no network client, no telemetry and no uploads.
- It never reads agent credential stores, never proxies subscription traffic and never changes auth settings.
- The JSON summary is bounded and redacted, and evidence stays on disk.

Details, including how to audit untrusted PRs: [docs/security.md](docs/security.md).

## Programmatic use

```ts
import { runAudit, scanFile, validateSummary } from 'stillgreen';
```

`summary.json` is the stable contract (`schemaVersion: 1`). The internal API may change before 1.0.

## Development

```sh
npm ci && npx playwright install chromium
npm run typecheck
npm run test:unit            # AST discovery, rewrite, classification, safety, report escaping
npm run test:integration     # real Chromium: demo, CLI contract, failure gates (flaky, crash, timeout, SIGINT, leaks, privacy),
                             # compare acceptance rows (A/B/C, mock replay under containment, approvals, repo unchanged)
scripts/compare-demo.sh      # the offline compare demo
npm run test:python          # builds the bundle and tests the PyPI launcher
npm pack                     # npm tarball
npm run build:python         # wheel + sdist in python/dist (uv)
```

The source is TypeScript and runs directly on Node's type stripping. The PyPI package ships an esbuild bundle of the same CLI. What was run, on which versions, and with what results is recorded in [docs/verification.md](docs/verification.md).

## License

[MIT](LICENSE) © 2026 sourena khanzadeh
