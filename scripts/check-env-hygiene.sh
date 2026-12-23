#!/usr/bin/env bash
# Environment-hygiene regression check for the Vite apps + edge functions.
#
# PERMANENT RULE (docs/ENV.md): no environment defaults or hardcoded
# environment values in source code. This script fails CI when any of the
# following appear anywhere it scans:
#   - `||` fallbacks / default assignment to env-reads (VITE_*, import.meta.env)
#   - hardcoded Supabase project URLs, publishable keys, JWTs
#   - hardcoded payment keys (Razorpay, Cashfree) in source
#   - common third-party API key patterns (Google/Firebase, Stripe, AWS, SendGrid)
#
# It must NEVER be "fixed" by adding a file to the skip list. If a value is
# genuinely required in a source file, it is not an environment value and does
# not belong to this repository's environment contract.
#
# Usage: scripts/check-env-hygiene.sh

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v rg >/dev/null 2>&1 || { echo "[FAIL] ripgrep (rg) is not installed, so nothing was checked" >&2; exit 1; }

FAILURES=0

check() {
  local label="$1"
  local pattern="$2"
  shift 2
  local matches
  local status=0
  matches="$(rg -n --no-heading "$pattern" "$@")" || status=$?
  # 0 = found, 1 = nothing found, anything else = the search itself failed.
  if [[ "$status" -gt 1 ]]; then
    echo "[FAIL] $label: the search could not run"
    FAILURES=$((FAILURES + 1))
    return
  fi
  if [[ -n "$matches" ]]; then
    echo "[FAIL] $label"
    echo "$matches"
    FAILURES=$((FAILURES + 1))
  else
    echo "[OK]   $label"
  fi
}

# App source plus app-level entry/static files that get served as-is.
# NOTE: scripts/ and docs/ are intentionally NOT scanned — they are the
# approved injection point for real values (see docs/ENV.md). .github/ is not
# scanned because workflow files legitimately carry public/test build defines.
APP_SRC=(apps/*/src apps/*/index.html apps/*/public)
check "hardcoded supabase URL"        "[a-z0-9]{20}\\.supabase\\.co"            "${APP_SRC[@]}" supabase/functions
check "publishable supabase key"      "sb_publishable_"                         "${APP_SRC[@]}"
check "supabase anon JWT"             "eyJ[A-Za-z0-9_-]{10,}\\.eyJ"             "${APP_SRC[@]}"
check "hardcoded razorpay key"        "rzp_(test|live)_[A-Za-z0-9]+"            "${APP_SRC[@]}"
check "hardcoded cashfree key"        "CF[A-Z0-9]{8,}_[A-Za-z0-9]+|cashfree.*(client_(id|secret)|public)" "${APP_SRC[@]}"
check "google/firebase api key"       "AIza[0-9A-Za-z_-]{20,}"                  "${APP_SRC[@]}" supabase/functions
check "stripe api key"                "(pk|sk)_(test|live)_[A-Za-z0-9]{10,}"     "${APP_SRC[@]}" supabase/functions
check "aws access key"                "AKIA[0-9A-Z]{16}"                        "${APP_SRC[@]}" supabase/functions
check "sendgrid api key"              "SG\\.[A-Za-z0-9_-]{10,}"                  "${APP_SRC[@]}" supabase/functions
# Shared-secret headers must come from Vault/env, never literals in live code.
# (Historical migrations are excluded on purpose — they are immutable history
# and the leaked payout-sync value is handled by rotation + filter-repo.)
check "hardcoded sync secret"         "x-sync-secret['\"[:space:]]*,[[:space:]]*['\"][0-9a-f]{24,}" "${APP_SRC[@]}" supabase/functions scripts

check "env fallback (|| default)"     "import\\.meta\\.env\\.[A-Z0-9_]+\\s*\\|\\|\\s*[\"']"  "${APP_SRC[@]}"
check "env fallback (?? default)"     "import\\.meta\\.env\\.[A-Z0-9_]+\\s*\\?\\?\\s*[\"']"  "${APP_SRC[@]}"
check "env mutation (||= / ??=)"      "import\\.meta\\.env\\.[A-Z0-9_]+\\s*(\\|\\||\\?\\?)=\\s*[\"']"  "${APP_SRC[@]}"

if [[ "$FAILURES" -gt 0 ]]; then
  echo
  echo "Environment hygiene check FAILED with $FAILURES violation(s)."
  echo "Environment values must come ONLY from build-time env vars / secrets. See docs/ENV.md."
  exit 1
fi

echo
echo "Environment hygiene check passed."
