#!/usr/bin/env bash
set -euo pipefail
# Offline scenario regression for reusable `deploy` dependency gate.
# Mirrors .github/workflows/deploy-supabase.yml `deploy.if`; `always() && !cancelled()`.
WF=.github/workflows/deploy-supabase.yml
TESTS=0; PASS=0

# verify workflow static gate terms
grep -q 'always() && !cancelled()' "$WF"
grep -q 'needs.verify-ci.result == .success.' "$WF"
grep -q 'needs.production-gate.result == .success. || needs.production-gate.result == .skipped.' "$WF"
grep -q 'inputs.target_env == .test. || needs.production-gate.result == .success.' "$WF"
grep -q 'needs: \[verify-ci, production-gate\]' "$WF"

allowed() { # $1 target_env $2 verify-ci result $3 production-gate result
  local target="$1" verify="$2" gate="$3"
  [[ "$target" == "test" || "$target" == "production" ]] || return 1
  [[ "$verify" == "success" ]] || return 1
  [[ "$gate" == "success" || "$gate" == "skipped" ]] || return 1
  if [[ "$target" == "test" ]]; then return 0; fi
  [[ "$gate" == "success" ]] || return 1
  return 0
}

check_accept(){ TESTS=$((TESTS+1)); local name="$1"; shift; if "$@"; then PASS=$((PASS+1)); else echo "FAIL accept: $name"; fi; }
check_reject(){ TESTS=$((TESTS+1)); local name="$1"; shift; if "$@"; then echo "FAIL reject: $name"; else PASS=$((PASS+1)); fi; }

# test + verify-ci success + production-gate skipped -> run
check_accept "test verify=success production-gate=skipped" allowed test success skipped
# test + verify-ci success + production-gate success -> run
check_accept "test verify=success production-gate=success" allowed test success success
# production + verify-ci success + production-gate success -> run
check_accept "production verify=success production-gate=success" allowed production success success

# reject failed/cancelled/unknown dependencies + production gate bypass + unauthorized target
check_reject "test verify-ci=failure" allowed test failure skipped
check_reject "test verify-ci=cancelled" allowed test cancelled skipped
check_reject "test verify-ci=skipped" allowed test skipped skipped
check_reject "test production-gate=failure" allowed test success failure
check_reject "test production-gate=cancelled" allowed test success cancelled
check_reject "test production-gate=unknown" allowed test success unknown
check_reject "production verify-ci=failure" allowed production failure success
check_reject "production verify-ci=cancelled" allowed production cancelled success
check_reject "production verify-ci=skipped" allowed production skipped success
check_reject "production production-gate=skipped" allowed production success skipped
check_reject "production production-gate=failure" allowed production success failure
check_reject "production production-gate=cancelled" allowed production success cancelled
check_reject "production production-gate=unknown" allowed production success unknown
check_reject "unauthorized target" allowed staging success skipped

echo "RESULT: $PASS/$TESTS passed"
[[ "$PASS" -eq "$TESTS" ]]
