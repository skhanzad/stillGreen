# Use pw-audit from Claude Code (Claude subscription)

You need:

- The official Claude Code client.
- A Claude account whose plan includes Claude Code, such as Pro or Max.
- Your Playwright project with its dependencies installed (`npm ci`) and Chromium available (`npx playwright install chromium`).

Claude Code runs the local `pw-audit` command in the session you are already using. pw-audit makes no model calls and needs no API key, MCP server or second agent. All the reasoning happens in your existing Claude Code session and counts toward your plan's usage limits, plus any extra usage you have enabled. Nothing here is unlimited or free.

## 1. Install pw-audit in the project

```sh
npm install --save-dev stillgreen   # or "file:../path/to/stillgreen" until the package is published
npm pkg set scripts.audit:e2e="pw-audit"
npm run --silent audit:e2e -- --version
```

## 2. Add the shared instructions (once per repository)

```sh
npx --no-install pw-audit init --agent claude           # preview only; writes nothing
npx --no-install pw-audit init --agent claude --write   # appends one marked block to ./CLAUDE.md
```

The command never touches global configuration.

- If `CLAUDE.md` imports `@AGENTS.md`, the block goes into `AGENTS.md` instead, so Claude loads it once.
- If the repo has only `AGENTS.md`, the command creates a `CLAUDE.md` that imports it. Claude Code reads `AGENTS.md` on its own only when no `CLAUDE.md` exists.

Running the command again changes nothing. To install by hand, copy the marked block from [`integrations/agent-instructions.md`](../../integrations/agent-instructions.md).

## 3. Start a fresh session and check the account

Open a clean shell **without provider API keys**. An `ANTHROPIC_API_KEY` in the environment takes precedence over your subscription login after you approve it. In non-interactive mode (`claude -p`) the key is always used.

```sh
env | grep -E '^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))=' && echo "unset these first" || echo "clean"
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
claude auth status --text   # login method only; never prints tokens
claude
```

In the session, run `/status`. It should show your Claude.ai subscription login, not an API key. If Claude Code offers to use a custom API key, **decline**. Run `/context all` if you want to confirm that `CLAUDE.md` was loaded.

## 4. Ask for the audit

Paste the shared prompt, which is identical for Codex:

> Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests.

Claude Code asks for permission before it runs `npm run --silent audit:e2e -- audit …`. Approve it, or decline and run it yourself. If you pre-approve the command in `.claude/settings.json`, that is your choice; pw-audit never edits settings. Expect exit code **1** for the demo, with the finding at `tests/dropdown.spec.ts:14`, the failure at line 20, and two `.webm` paths.

## 5. Check a change before and after (`pw-audit compare`)

The same session can check a branch or pull request against its base. Fetch the base yourself first; pw-audit never fetches, checks out or stashes. Paste:

> Compare tests/ against origin/main with the local auditor, the way a pull request would be compared. Explain each finding and the A/B/C runs behind it. Do not edit the application, the tests or the approvals file.

Claude asks before it runs something like `npm run --silent audit:e2e -- compare tests/ --base origin/main --merge-base --project chromium --json`. The shared instructions tell it to:

- describe what changed and what each run showed, never who made the change or why;
- leave tests, helpers, snapshots and `pw-audit.approvals.json` as they are. If a change is intentional, the report prints an approval entry for **you** to review and commit on the base branch;
- report refused, omitted or inconclusive work as unfinished, never as clean.

Mock replay (`--replay-mocks --mock-origin self`) runs inside an OS sandbox that only allows loopback. It worked from a Claude Code session on macOS during development; if containment cannot be set up, the experiment is refused with the reason and the exit code is 3.

## Non-interactive check (`claude -p`)

`-p` mode cannot show permission prompts. Pre-approve only the audit command (and the `echo` that prints its exit code). Nothing else:

```sh
env -i PATH="$PATH" HOME="$HOME" USER="$USER" TERM="$TERM" SHELL="$SHELL" \
  claude -p "Audit tests/dropdown.spec.ts with the local auditor. Tell me whether a passing test depends on a browser-side patch. Show the line and both recordings. Do not edit the application or tests." \
  --allowedTools "Bash(npm run --silent audit:e2e:*)" "Bash(echo:*)" --max-turns 20
```

`env -i` starts the client with no provider keys in its environment, so it uses your subscription login. This is the command used for the live check in [docs/verification.md](../verification.md).

## If a plan limit interrupts the session

The audit does not depend on the agent. Run it yourself and pick up from the saved report:

```sh
npm run --silent audit:e2e -- audit tests/dropdown.spec.ts --project chromium; echo "exit $?"
npm run --silent audit:e2e -- report            # prints the latest report.html path
npm run --silent audit:e2e -- report --open     # opens it in your browser (opt-in)
```

Later, you can point any session at `.pw-audit/latest.json`.

## Notes on privacy

- Everything Claude reads (the JSON summary, test source, logs) becomes part of your Claude session. The JSON summary is bounded and redacted, but avoid asking the agent to read raw traces or videos.
- pw-audit never reads Claude credential stores, never proxies requests and never changes your auth settings.
