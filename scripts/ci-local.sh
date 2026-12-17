#!/usr/bin/env bash
# Standalone CI gate for the demo: no agent clients, no API keys, no model or network services.
# Runs every demo spec through pw-audit in a scrubbed environment and checks the exit statuses.
#
#   scripts/ci-local.sh            # scrubbed environment
#   scripts/ci-local.sh --offline  # macOS: also deny all outbound network except localhost (sandbox-exec)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
demo="$root/examples/checkout-demo"
offline=0
[[ "${1:-}" == "--offline" ]] && offline=1

[[ -x "$root/dist/cli.js" ]] || { echo "build first: npm run build" >&2; exit 2; }
[[ -d "$demo/node_modules/@playwright/test" ]] || { echo "install the demo first: (cd examples/checkout-demo && npm ci && npx playwright install chromium)" >&2; exit 2; }

# Only what Node and Playwright need. Provider credentials cannot leak in: they are not passed at all.
clean_env=(env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=${TMPDIR:-/tmp}" "LANG=${LANG:-C.UTF-8}" "CI=1")
[[ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]] && clean_env+=("PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH")

profile=""
cleanup() { rm -rf "$demo/.pw-audit-ci"; [[ -z "$profile" ]] || rm -f "$profile"; }
trap cleanup EXIT

runner=("${clean_env[@]}")
if [[ $offline -eq 1 ]]; then
  if [[ "$(uname)" != "Darwin" ]] || ! command -v sandbox-exec >/dev/null; then
    echo "--offline needs macOS sandbox-exec; on Linux run this script in a container with --network none" >&2
    exit 2
  fi
  profile="$(mktemp -t pw-audit-offline)"
  cat > "$profile" <<'SB'
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
SB
  runner=(sandbox-exec -f "$profile" "${clean_env[@]}")
  echo "offline mode: outbound network denied except localhost"
fi

status=0
check() {
  local spec="$1" expected="$2" code=0
  (cd "$demo" && "${runner[@]}" node "$root/dist/cli.js" audit "$spec" --project chromium --quiet --output-dir .pw-audit-ci >/dev/null) || code=$?
  if [[ "$code" -eq "$expected" ]]; then
    printf '  ok    %-30s exit %s\n' "$spec" "$code"
  else
    printf '  FAIL  %-30s exit %s (expected %s)\n' "$spec" "$code" "$expected"
    status=1
  fi
}

echo "pw-audit standalone CI ($(node --version), no agent clients, no API keys)"
check tests/dropdown.spec.ts 1        # confirmed dependency
check tests/dropdown-fixed.spec.ts 0  # same patch, repaired app: no dependency observed
check tests/clean.spec.ts 0           # no candidates
check tests/mock.spec.ts 0            # network mock: review item, never an accusation
check tests 1                         # whole suite: precedence 2 > 1 > 3 > 0
exit $status
