# stillgreen (pw-audit) for Python environments

**Does your passing Playwright test still pass when the browser-side patch is removed?**

`pw-audit` finds statements in Playwright tests that change the page from inside the browser, such as `page.evaluate(...)` adding a missing click handler, flipping a flag or overwriting a function. It runs the test twice unchanged, then twice with that one statement replaced by a no-op. If the test passes as written and fails without the patch, the passing result depends on the test patching the app. You get the line, both recordings and an offline report.

This PyPI package is a thin launcher for the same CLI that is published to npm. It is for teams that install tools with `pip`, `pipx` or `uv tool`:

```sh
pipx install stillgreen        # or: uv tool install stillgreen
cd your-playwright-project
pw-audit scan tests/
pw-audit audit tests/checkout.spec.ts --project chromium; echo "exit $?"
```

## Requirements

- **Node.js 22.12 or newer** on `PATH` (or set `STILLGREEN_NODE=/path/to/node`). The auditor drives your project's own Playwright.
- `@playwright/test` installed in the project (`npm ci`) and its browsers installed (`npx playwright install chromium`). pw-audit never downloads anything.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Clean: no unapproved dependency, and the audit was complete |
| 1 | Confirmed unapproved dependency |
| 2 | Configuration or execution error |
| 3 | Incomplete or inconclusive |

If two outcomes apply, the higher-priority code wins, in the order 2 > 1 > 3 > 0.

The full documentation covers the offline report, approvals, the JSON schema, the Claude Code and Codex setup guides, and the security model. It is in the project's main README.
