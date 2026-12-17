# Use pw-audit from the OpenAI Codex CLI (Sign in with ChatGPT)

You need:

- The official Codex CLI, signed in with **Sign in with ChatGPT**, on a plan and workspace that allow Codex.
- Your Playwright project with its dependencies installed (`npm ci`) and Chromium available (`npx playwright install chromium`).

Codex runs the same local `pw-audit` command, with the same JSON schema and the same findings as Claude Code or a plain terminal. pw-audit makes no model calls and needs no API key, MCP server or second agent. Codex usage counts toward your ChatGPT plan's limits. Nothing here is unlimited or free.

## 1. Install pw-audit in the project

```sh
npm install --save-dev stillgreen   # or "file:../path/to/stillgreen" until the package is published
npm pkg set scripts.audit:e2e="pw-audit"
```

## 2. Add the shared instructions

```sh
npx --no-install pw-audit init --agent codex           # preview only
npx --no-install pw-audit init --agent codex --write   # appends one marked block to ./AGENTS.md
```

Codex reads `AGENTS.md` (and `AGENTS.override.md`) from the project root down to the working directory. It has no import syntax and a default size limit of 32 KiB. The block is about 2 KiB. Use `--agent both` to set up Claude Code too; the command avoids loading the guidance twice.

## 3. Start a fresh session and check the account

Open a clean shell **without provider API keys**:

```sh
env | grep -E '^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)=' && echo "unset these first" || echo "clean"
unset OPENAI_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN
codex login status        # expect: "Logged in using ChatGPT" (prints no credentials)
codex
```

If it says you are logged in with an API key, run `codex logout`, then `codex login` and choose **Sign in with ChatGPT**. Don't paste an API key when asked. API-key usage is billed at API rates, not against your plan. To confirm the instructions loaded, ask Codex to "list the instruction sources you loaded".

## 4. Ask for the audit

Paste the shared prompt, identical to the Claude Code one:

> Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests.

### Local command execution in Codex

pw-audit starts a local web server on `127.0.0.1` and launches Chromium. On macOS, Codex's `workspace-write` sandbox blocks both. We verified this with Codex CLI 0.177.4:

- With the default sandbox, the server cannot bind `127.0.0.1`. pw-audit exits **2** with `localhost-blocked`.
- With `-c sandbox_workspace_write.network_access=true`, the server can bind, but Chromium cannot register its Mach ports. pw-audit exits **2** with `browser-launch-failed`.

Either way the error names the cause and the fix. Nothing is reported as clean, and no file is touched.

**Interactive session (recommended):** Codex asks to run the command outside the sandbox. **Approve that one command** (`npm run --silent audit:e2e -- audit …`). Then:

- pw-audit does not need internet access.
- It writes only to `.pw-audit/` and to temporary directories.
- You don't need `--dangerously-bypass-approvals-and-sandbox` or `--sandbox danger-full-access`, and shouldn't use them.

**Non-interactive (`codex exec`):** plain `codex exec` rejects approval requests automatically, so the audit stops at `localhost-blocked`. Add `--approve-for-me`. Codex then sends each request to its built-in automatic review instead of rejecting it, and everything else stays in the `workspace-write` sandbox:

```sh
codex exec --approve-for-me --ephemeral "Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests."
```

This is the command used for the live check in [docs/verification.md](../verification.md):

1. The first attempt, inside the sandbox, exited 2 with `localhost-blocked`.
2. Codex asked to rerun that one command outside the sandbox, and the automatic review allowed it.
3. The rerun completed with exit 1 and both recordings.

The reviewer decides each request on its own, so it can also refuse. If you'd rather not delegate the decision, run the audit yourself and hand Codex the result:

```sh
npm run --silent audit:e2e -- audit tests/dropdown.spec.ts --project chromium --json > audit.json; echo "exit $?"
codex exec "Read audit.json (a pw-audit summary). Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests."
```

On Linux, the outcome depends on your sandbox and seccomp settings. pw-audit uses the same checks there, so a blocked server or browser still exits 2 and is never reported as clean. We have not run Codex on Linux.

## Check a change before and after (`pw-audit compare`)

Ask with the same wording as in Claude Code:

> Compare tests/ against origin/main with the local auditor, the way a pull request would be compared. Explain each finding and the A/B/C runs behind it. Do not edit the application, the tests or the approvals file.

The shared instructions tell Codex to describe what changed and what each run showed, never who changed it or why; to leave tests, snapshots and `pw-audit.approvals.json` alone (an approval is your decision); and to report refused, omitted or inconclusive work as unfinished.

We have not run `compare` through Codex. Its A/B/C verification starts the same local server and browser as `audit`, so expect the same sandbox prompt. `--replay-mocks` also starts its own OS sandbox (`sandbox-exec` on macOS); if that cannot run inside the Codex sandbox, the experiment is refused with the reason (exit 3), never run uncontained. The fallback is the same as for `audit`: run it yourself and hand Codex the JSON.

```sh
npm run --silent audit:e2e -- compare tests/ --base origin/main --merge-base --project chromium --json > compare.json; echo "exit $?"
codex exec "Read compare.json (a pw-audit compare summary). Explain each finding and the A/B/C runs behind it. Do not edit the application, the tests or the approvals file."
```

## If a plan limit interrupts the session

```sh
npm run --silent audit:e2e -- audit tests/dropdown.spec.ts --project chromium; echo "exit $?"
npm run --silent audit:e2e -- report    # path to the latest offline report
```

## Notes on privacy

- Anything Codex reads becomes part of your Codex session.
- pw-audit never reads `~/.codex/auth.json` or the OS keyring, never proxies requests, and never changes how you are logged in.
