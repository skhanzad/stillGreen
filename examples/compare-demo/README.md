# `pw-audit compare` demo

An offline, scripted walk-through of `pw-audit compare` on a small checkout app. Run it from the repository root:

```sh
npm ci && npx playwright install chromium   # once
scripts/compare-demo.sh                     # or: scripts/compare-demo.sh /path/to/empty/dir
```

The script copies `project/` into a new, throwaway Git repository (never this checkout) and then plays three steps:

| Step | What changes | Expected |
| --- | --- | --- |
| 1. The pull request | `steps/1-green-ci/`: the app adds a handling fee ($22 → $23) and a payment client that gets 503 locally; the tests lose the total check and gain a payment mock. Plain `playwright test` passes. | exit 0 |
| 2. `pw-audit compare tests --base main --replay-mocks --mock-origin self` | Finds the removed assertion and the added mock statically; C (head app + base tests) fails both original tests; removing the mock makes the payment test fail against the local 503. | exit 1 |
| 3. A real fix | `steps/2-real-fix/`: the fee is waived from $20, the payment client uses its local sandbox, the original tests are back. | exit 0 |

It takes about a minute on a laptop, needs no network and no keys, and prints a ✓ or ✗ line per step. The recorded output is in [docs/demo/compare-transcript.txt](../../docs/demo/compare-transcript.txt); `pw-audit report --compare`, run inside the working directory, prints the path of the latest offline report.

The demo's mock replay runs under the OS sandbox described in the README. If it cannot be set up on your machine, step 2 still exits 1 for the hidden regressions, but the mock experiment is reported as refused, with the reason, instead of as a confirmed dependency.
