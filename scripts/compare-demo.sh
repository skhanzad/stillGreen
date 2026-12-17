#!/usr/bin/env bash
# pw-audit compare demo. Offline; about two minutes on a laptop.
#
#   scripts/compare-demo.sh [workdir]
#
# Builds a throwaway Git repository from examples/compare-demo (never touches this checkout's
# history), then:
#   1. a pull request whose Playwright suite is green,
#   2. pw-audit compare finds the removed price check, the hidden regression and the mock the
#      payment test depends on (exit 1),
#   3. a real fix is verified against the original tests (exit 0).
# Needs: npm ci in this checkout and `npx playwright install chromium` (no network at run time).
set -uo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
demo="$root/examples/compare-demo"
cli="$root/dist/cli.js"
[[ -d "$root/node_modules/@playwright/test" ]] || { echo "Run npm ci in $root first." >&2; exit 2; }
[[ -f "$cli" ]] || (cd "$root" && npm run build >/dev/null) || exit 2

work="${1:-$(mktemp -d "${TMPDIR:-/tmp}/pw-audit-compare-demo.XXXXXX")}"
mkdir -p "$work"
if [[ -n "$(ls -A "$work")" ]]; then echo "$work is not empty." >&2; exit 2; fi
cd "$work" || exit 2

# A private identity and config for the throwaway repository only.
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.invalid GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.invalid
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
failures=0
expect() {
  local got="$1" want="$2" what="$3"
  if [[ "$got" -eq "$want" ]]; then printf '  ✓ %s: exit %s\n' "$what" "$got"; else printf '  ✗ %s: exit %s (expected %s)\n' "$what" "$got" "$want"; failures=$((failures + 1)); fi
}

cp -R "$demo/project/." .
mv gitignore.txt .gitignore
ln -s "$root/node_modules" node_modules
git init -q -b main
git add -A && git commit -q -m "Checkout: order total and payment"

bold "1. The pull request: a new payment client and a pricing refactor. Its Playwright suite is green."
git switch -q -c feature/payment-client
cp -R "$demo/steps/1-green-ci/." .
git commit -qam "Switch to the new payment client; update the checkout tests"
git --no-pager diff --stat main
port="$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
PORT="$port" node_modules/.bin/playwright test --reporter=line
expect $? 0 "playwright test on the pull request"

bold "2. pw-audit compare tests --base main --replay-mocks --mock-origin self"
node "$cli" compare tests --base main --replay-mocks --mock-origin self --quiet
code=$?
expect "$code" 1 "compare finds the removed check, the hidden regression and the mock dependency"

bold "3. A real fix: the fee is waived from \$20, the payment client uses its local sandbox, the original tests are back."
cp -R "$demo/steps/2-real-fix/." .
git commit -qam "Waive the handling fee from \$20; use the payment sandbox locally; restore the tests"
node "$cli" compare tests --base main --replay-mocks --mock-origin self --quiet
code=$?
expect "$code" 0 "compare verifies the fix against the original tests"

bold "Done. Reports: pw-audit report --compare (in $work). Everything stayed on this machine."
exit $((failures > 0 ? 1 : 0))
