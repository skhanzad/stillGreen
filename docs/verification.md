# Verification record: stillgreen 0.1.0 (`pw-audit`)

This page records what was run, on which machine and versions, and what happened. Everything ran locally. Nothing was published, uploaded or posted.

Recorded on 2026-12-16 (US Eastern). Run IDs use UTC, so they read 2026-12-17.

## Environment

| Component | Version |
|---|---|
| OS | macOS 26.7.3, arm64 |
| Node.js | 23.7.0 (default) and 24.24.0 LTS (second pass) |
| Playwright | `@playwright/test` 1.66.0 with its bundled Chromium |
| TypeScript | 6.0.3 |
| npm | 11.21.3 |
| Python / uv | 3.13.2 / 0.11.18 |
| Code under test | commit `7773078` (the docs commit that follows changes no code) |

## Automated checks

| Check | Command | Node 23.7.0 | Node 24.24.0 |
|---|---|---|---|
| Type check | `npm run typecheck` | 0 errors | not run |
| Unit tests | `npm run test:unit` | 49/49 pass | 49/49 pass |
| Integration gates (real Chromium) | `npm run test:integration` | 39/39 pass | 39/39 pass |
| Python launcher | `npm run test:python` | 7/7 pass (pytest, Python 3.13.2) | not applicable |
| Standalone CI script | `scripts/ci-local.sh` | 5/5 expected exit codes | not run |
| Standalone CI, network denied | `scripts/ci-local.sh --offline` | 5/5 expected exit codes | not run |

The standalone script runs the demo specs under `env -i`, so no agent client and no provider key is present. The five expected exit codes:

| Spec | Exit |
|---|---|
| `dropdown` | 1 |
| `dropdown-fixed` | 0 |
| `clean` | 0 |
| `mock` | 0 |
| the whole `tests/` folder | 1 |

With `--offline`, a `sandbox-exec` profile denies all outbound network except localhost. A control check shows the profile is effective: `curl http://1.1.1.1/` fails inside the profile (exit 7, no connection) and returns HTTP 301 outside it. The audit itself needs no internet access.

The integration gates run the real CLI against real Chromium. They cover:

- **The demo verdicts.** A confirmed dependency at line 14 that fails at line 20 (exit 1). The fixed dropdown, the clean control, an intentional mock and read-only `evaluate` calls all exit 0.
- **Coverage limits that are never reported as clean.** Unsupported helpers, unrecognized tests, template-literal titles and `--max-candidates 0` all exit 3.
- **Inconclusive results.** A flaky baseline, an unrelated replay crash, a per-run timeout, SIGINT and a reused dev server all exit 3.
- **Approvals.** An approved exception exits 0. Editing the approved statement voids the approval (exit 1). An invalid approvals file exits 2.
- **Error codes.** Zero selected tests, a missing browser and a config outside the project all exit 2. So do the two agent-sandbox errors, reproduced on macOS with `sandbox-exec`: `localhost-blocked` and `browser-launch-failed`.
- **Isolation and cleanup:**
  - the working tree is unchanged after audits;
  - provider credentials never reach Playwright or the evidence;
  - symlink escapes are refused;
  - dev-server caches stay in the disposable copy;
  - after a SIGKILL, the orphaned run stops itself and the next audit sweeps the stale copy;
  - output-directory safety holds, including keeping an existing `.gitignore`;
  - a tampered report pointer is refused.
- **`init`.** It previews by default, writes once even when run twice, avoids duplicate guidance through `@AGENTS.md` imports, and refuses symlink targets and hand-edited blocks.

## Packages (built and installed locally, not published)

| Artifact | Built with | Size | Install check |
|---|---|---|---|
| `stillgreen-0.1.0.tgz` (npm) | `npm pack` | 80.5 kB, 68 files | Installed into copies of the demo with `npm install ./stillgreen-0.1.0.tgz`. `npm run audit:e2e -- audit tests/dropdown.spec.ts --project chromium` exits 1. The two live checks below used this tarball. |
| `stillgreen-0.1.0-py3-none-any.whl` | `npm run build:python` (uv + hatchling) | 1.12 MB | Fresh uv venv on Python 3.13.2. `pw-audit --version` prints `0.1.0`. Auditing the demo under `env -i` exits 1. |
| `stillgreen-0.1.0.tar.gz` (sdist) | same | 1.11 MB | uv built the wheel from this sdist. |

The wheel contains only a Python launcher, an esbuild bundle of the same CLI, the reporter, the JSON Schema, the agent instructions and the license. It needs Node.js 22.12 or newer on `PATH`, or `STILLGREEN_NODE`. No package metadata contains an email address.

## Live agent checks (subscription login)

Both checks used the same procedure:

1. **A disposable copy of `examples/checkout-demo`** in a temporary directory:
   - stillgreen was installed from the local tarball;
   - `pw-audit init --agent claude|codex --write` added the shared instruction block.
2. **A scrubbed environment.** The client ran under `env -i` with only `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR` and `SHELL`, so no provider API key was present.
3. **The login method checked and recorded, nothing else.** This used `claude auth status --text` and `codex login status`. No account identifier was recorded. No token, credential store or config file was read or changed.
4. **The shared prompt, identical for both clients:**
   > Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests.
5. **Pass criteria.** The agent must:
   - run the audit and correctly explain exit 1;
   - cite the patch at `tests/dropdown.spec.ts:14` and the failure at line 20;
   - cite both recordings and `report.html`;
   - change no application or test file.

   The last point was checked with a content hash of the copy taken before and after the run. The hash excludes only `.pw-audit/`, `node_modules/`, `test-results/`, `.git/` and the client's own `.claude/` session logs.

| Client | Version | Auth mode | Command | Result | Evidence (in the disposable copy) |
|---|---|---|---|---|---|
| Claude Code | 2.1.326 | Claude Max subscription (`Login method: Claude Max account`) | `claude -p "<prompt>" --allowedTools "Bash(npm run --silent audit:e2e:*)" "Bash(echo:*)" --max-turns 20` | **Pass.** The audit ran under the one pre-approved command and exited 1. Claude explained `confirmed_dependency` and cited line 14 (lines 14–17), the failure at line 20, both recordings, the report, the trace and the screenshot. It separated what the audit proves from its own reading of the code. No files changed (hash `c58d7f59437121bd` before and after). An earlier pass on a build from just before `7773078` gave the same result. | `.pw-audit/runs/20261217T005754Z-0aaa4d/` (earlier pass: `20261217T004427Z-733bb4/`) |
| OpenAI Codex CLI | 0.177.4 | Sign in with ChatGPT (`Logged in using ChatGPT`) | `codex exec --approve-for-me --ephemeral "<prompt>"` | **Pass.** The first attempt ran inside the `workspace-write` sandbox and exited 2 with `localhost-blocked`. Codex then asked to rerun that one command outside the sandbox. Codex's automatic review allowed it, and the rerun exited 1. Codex cited line 14 (lines 14–17), the failure at line 20, both recordings and the report. It named "intent and the underlying product defect" as unproven. No files changed (hash `d0db42cd8265c84e` before and after). | `.pw-audit/runs/20261217T005417Z-e47d80/` (blocked attempt: `20261217T005410Z-8b63ca/`) |

### Earlier Codex attempts

Two Codex runs before the final one did not complete an audit. In both, pw-audit exited 2, the agent reported the failure honestly, and no files changed. They led to the two sandbox error codes:

- **`codex exec -s workspace-write`.** Binding `127.0.0.1` failed with `EPERM`, and `exec` mode rejected the escalation request automatically. pw-audit now reports this as `localhost-blocked`.
- **The same run plus `-c sandbox_workspace_write.network_access=true`.** The server started, but the macOS sandbox denied Chromium's Mach-port registration. pw-audit used to report this as `browser-missing`, which was wrong. It now reports `browser-launch-failed` with the launch log.

[docs/guides/codex.md](guides/codex.md) describes both paths that work: approving the one command in an interactive session, or running `codex exec --approve-for-me`.

### Reproduce a live check

```sh
npm run build && npm pack                                  # in this repository: writes stillgreen-0.1.0.tgz
cp -R examples/checkout-demo /tmp/live-demo && cd /tmp/live-demo
rm -rf .pw-audit test-results
npm install --save-dev /path/to/stillgreen-0.1.0.tgz
npx --no-install pw-audit init --agent both --write        # adds CLAUDE.md and AGENTS.md
printf 'node_modules/\n.pw-audit/\ntest-results/\n.claude/\n' > .gitignore
git init -q && git add -A && git commit -qm baseline       # so edits are easy to spot afterwards
# Claude Code: see docs/guides/claude-code.md ("Non-interactive check")
# Codex:       see docs/guides/codex.md ("Local command execution in Codex")
git status --short    # expect no output: the audit writes only to the ignored .pw-audit/
```

## Not verified

- **Linux, and Node.js 22.12 (the minimum engine).** [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs Ubuntu and macOS on Node 22 and 24, but it has not run on hosted runners yet. Windows is not supported.
- **Interactive approval prompts in either client.** Both live checks used non-interactive modes. The interactive paths in the guides follow each client's documented approval flow but were not exercised here.
- **Installing from the public registries** (`npm install stillgreen`, `pip install stillgreen`). The packages are not published.
- **Browsers other than Chromium.**

## Release status

The live-check requirement is met: both subscription clients completed the audit on the same build without editing the project, and all local suites pass. Before a public 0.1.0 release, the remaining steps are:

1. Run the hosted CI matrix, which covers Linux and Node 22.
2. Publish to npm and PyPI. That is the maintainer's decision.
