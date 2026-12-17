# Security, privacy and trust model

## What pw-audit is not

- **Not a sandbox.** Each trial runs in a disposable copy of your working tree, so the original files are never edited. The tests in that copy still run with your user's privileges, your filesystem and your network. A malicious test can do anything your test suite could do.
- **Not a verdict on intent.** A confirmed dependency means "this passing test stops passing when this one statement is removed". On its own, it proves neither deliberate cheating nor a product bug.
- **Not adversarial-proof.** Tests are never told which phase they run in. Still, a test written to detect the audit, for example by reading its own source for the replay edit, can behave differently under it.

**Run pw-audit only on projects you trust.**

## What it does to protect you

| Concern | Behavior |
| --- | --- |
| Original repository | Trials edit only temporary copies. pw-audit writes only to `.pw-audit/` (or `--output-dir`), which contains a `.gitignore` that ignores everything. |
| Secrets in the tree | Copies leave out `.env*` (except `.env.example`/`.sample`/`.template`), `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `.aws`, `.ssh`, `.gnupg`, `.docker`, `credentials.json`, `.claude`, `.codex`, VCS folders and earlier test artifacts. |
| Symlinks | A symlink that resolves outside the project root stops the audit (exit 2). Links inside the project are recreated as relative links into the copy. |
| Dependencies | Each copy gets a real `node_modules` directory whose entries are links to your installed packages, merged with hoisted ancestors. Dev-server caches (`.vite`, `.cache`) are therefore written to the copy. A tool that writes *inside* a package directory still reaches the original. Nothing is installed or downloaded. |
| Environment | Child processes receive an allowlist (`PATH`, `HOME`, locale, `CI`, `PLAYWRIGHT_BROWSERS_PATH`, OS essentials). Anything secret-shaped is dropped unless you pass `--pass-env NAME`. Provider credentials (`ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, …) are **always** dropped. |
| Processes | Every Playwright run has a wall-clock limit. pw-audit tracks the whole process tree, including detached browsers and web servers, and terminates it on timeout, Ctrl-C, SIGTERM, SIGHUP or exit. If pw-audit itself is killed with SIGKILL, a watchdog in the generated config stops the orphaned run, and the next audit removes the leftover temporary copy. |
| Live servers | `webServer.reuseExistingServer` is forced off, so trials never attach to a dev server that is already running. |
| Output directory | The output directory may not be the project root or one of its parents, and may not be a symlink. pw-audit writes a `.gitignore` only into a directory it created; it never replaces your own. `report --open` only opens an `.html` file inside `<output-dir>/runs`, whatever `latest.json` says. |
| Retries and side effects | Workers = 1, retries = 0 and repeat-each = 1, passed on the command line so they override project-level settings. pw-audit never retries a failed run behind your back. If your tests make real payments, send email or write to external systems, **don't audit them**. Point `baseURL` and `webServer` at a disposable local app; the example reads `PW_AUDIT_PORT` so every run gets its own server. |
| Report | It is offline. Every user-controlled string is HTML-escaped. A strict Content-Security-Policy allows only inline code, and there are no remote scripts, fonts or images. Evidence links are relative paths. |
| Agent exposure | The JSON summary is bounded (snippets ≤ 600 chars, messages ≤ 800, ≤ 100 items) and redacted: key-shaped strings and your home directory are removed. Raw logs, traces and videos stay on disk. **Anything an agent reads enters its provider session.** |
| Uploads | None. pw-audit has no network client. It makes no model API calls and collects no telemetry. |
| Agent credentials | pw-audit never reads Claude or Codex credential stores, never proxies subscription traffic and never changes authentication settings. |

## Auditing untrusted pull requests

Don't run pw-audit, or the PR's tests at all, on a developer machine or a CI runner that holds secrets. Use a disposable, isolated runner instead:

1. Use an ephemeral VM or container that is destroyed after the job, with no cloud credentials, no deploy keys and no package-publishing tokens.
2. Use a read-only checkout token (`permissions: contents: read`). Don't use `pull_request_target` with a checkout of the PR head.
3. Block outbound network after installing dependencies, for example by running the job in a container with `--network none`. The example app and pw-audit only need `127.0.0.1`.
4. Don't upload artifacts automatically. If a maintainer needs the evidence, copy it out of the runner by hand after reviewing it.
5. Gate on the exit code: `1` blocks the merge; `2` and `3` need a human to look.

See [`examples/ci/pw-audit.yml`](../examples/ci/pw-audit.yml) for a local-only GitHub Actions job.
