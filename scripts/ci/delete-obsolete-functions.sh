#!/usr/bin/env bash
set -euo pipefail
# Safely delete known-obsolete Supabase Edge Functions.
# FAIL CLOSED: listing failure, invalid JSON, invalid schema, or deletion failure exits non-zero.
# Only skip a function when valid listing output proves it is absent. No `|| true`.
PROJECT_REF=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-ref) PROJECT_REF="${2:-}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done
fail() { echo "FAIL_CLOSED: $*" >&2; exit 1; }
[[ -n "$PROJECT_REF" ]] || fail "missing --project-ref"
command -v supabase >/dev/null 2>&1 || fail "supabase CLI not available"
command -v jq >/dev/null 2>&1 || fail "jq not available"

OBSOLETE=(create-signed-upload request-refund-upi withdraw-wallet cashfree-webhook sync-payout-status create-booking create-payment-order geocode
  login register verify-otp forgot-password change-password check-account
  complete-google-profile register-free-event check-ownership get-wallet-statement cancel-community-deletion admin-list-profiles)

# Read-only listing must succeed and emit JSON array. No fallback/skip on listing failure.
if ! LIST_JSON="$(supabase functions list --project-ref "$PROJECT_REF" --output json)"; then
  fail "supabase functions list failed; refusing to delete"
fi
[[ -n "$LIST_JSON" ]] || fail "empty functions list output; refusing to delete"

if ! printf '%s' "$LIST_JSON" | jq -e '. | type == "array"' >/dev/null; then
  fail "invalid JSON/not array from supabase functions list; refusing to delete"
fi
if ! printf '%s' "$LIST_JSON" | jq -e 'all(.[]; (.name | type == "string") and (.name | length > 0))' >/dev/null; then
  fail "invalid schema from supabase functions list (missing name); refusing to delete"
fi

# A deployed function that is neither in this repository nor known to be obsolete
# is running code nobody reviews. Name it and stop.
FUNCTIONS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../supabase/functions" && pwd)"
while read -r fn; do
  [[ -d "$FUNCTIONS_DIR/$fn" ]] && continue
  [[ " ${OBSOLETE[*]} " == *" $fn "* ]] || fail "deployed function '$fn' is not in this repository"
done < <(printf '%s' "$LIST_JSON" | jq -r '.[].name')

for fn in "${OBSOLETE[@]}"; do
  if printf '%s' "$LIST_JSON" | jq -e --arg fn "$fn" 'any(.[]; .name == $fn)' >/dev/null; then
    # No `|| true`. Deletion failure exits non-zero.
    supabase functions delete "$fn" --project-ref "$PROJECT_REF"
  else
    echo "Skipping obsolete function $fn: not present"
  fi
done
