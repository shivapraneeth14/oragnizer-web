#!/usr/bin/env bash
set -uo pipefail
# Offline adversarial tests for CI/CD fail-closed guards. Synthetic fixtures only. No real secrets.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESOLVER="$ROOT/ci/resolve-target-env.sh"
VALIDATOR="$ROOT/ci/validate-supabase-target.sh"
MAP="$ROOT/ci/env-map.json"
TESTS=0; PASS=0

check_reject() { TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then echo "FAIL (expected reject): $name"; else PASS=$((PASS+1)); fi; }
check_accept() { TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then PASS=$((PASS+1)); else echo "FAIL (expected accept): $name"; fi; }

echo "== resolver adversarial tests =="
check_accept "PR validation" "$RESOLVER" --event pull_request --ref refs/pull/1/merge --deploy-kind none
check_reject "PR deploy" "$RESOLVER" --event pull_request --ref refs/heads/dev --deploy-kind supabase-test
check_reject "pull_request_target" "$RESOLVER" --event pull_request_target --ref refs/heads/dev --deploy-kind none
check_accept "dev push test deploy" "$RESOLVER" --event push --ref refs/heads/dev --deploy-kind supabase-test
check_reject "dev push prod deploy" "$RESOLVER" --event push --ref refs/heads/dev --deploy-kind supabase-prod
check_reject "main push prod deploy" "$RESOLVER" --event push --ref refs/heads/main --deploy-kind supabase-prod
check_accept "main push no deploy" "$RESOLVER" --event push --ref refs/heads/main --deploy-kind none
check_accept "prod dispatch" "$RESOLVER" --event workflow_dispatch --ref refs/heads/main --confirm deploy-prod --deploy-kind supabase-prod
check_reject "prod dispatch no confirm" "$RESOLVER" --event workflow_dispatch --ref refs/heads/main --deploy-kind supabase-prod
check_reject "prod dispatch wrong ref" "$RESOLVER" --event workflow_dispatch --ref refs/heads/dev --confirm deploy-prod --deploy-kind supabase-prod
check_reject "prod dispatch test kind" "$RESOLVER" --event workflow_dispatch --ref refs/heads/main --confirm deploy-prod --deploy-kind supabase-test
check_reject "tag ref" "$RESOLVER" --event push --ref refs/tags/v1 --deploy-kind none
check_reject "short dev ref" "$RESOLVER" --event push --ref dev --deploy-kind supabase-test
check_reject "unknown event" "$RESOLVER" --event schedule --ref refs/heads/main --deploy-kind none
check_reject "unknown event deploy" "$RESOLVER" --event schedule --ref refs/heads/main --deploy-kind supabase-test
check_reject "nested main prefix" "$RESOLVER" --event push --ref refs/heads/main/feature --deploy-kind supabase-prod

echo "== validator adversarial tests =="
export SUPABASE_ACCESS_TOKEN="ci-synthetic-token"
export SUPABASE_DB_PASSWORD="ci-synthetic-db-password"
check_accept "test valid" "$VALIDATOR" --target-env test --map-file "$MAP" --actual-ref ofvfasdgdwkehdcjugnf
check_accept "prod valid" "$VALIDATOR" --target-env production --map-file "$MAP" --actual-ref vdxspyumkvwawmqwfkzr
check_reject "test actual prod" "$VALIDATOR" --target-env test --map-file "$MAP" --actual-ref vdxspyumkvwawmqwfkzr
check_reject "prod actual test" "$VALIDATOR" --target-env production --map-file "$MAP" --actual-ref ofvfasdgdwkehdcjugnf
check_reject "missing actual" "$VALIDATOR" --target-env production --map-file "$MAP" --actual-ref ""
check_reject "unknown env" "$VALIDATOR" --target-env staging --map-file "$MAP" --actual-ref ofvfasdgdwkehdcjugnf
check_reject "missing map" "$VALIDATOR" --target-env test --map-file /nonexistent --actual-ref ofvfasdgdwkehdcjugnf

echo "== validator requires protected env-scoped credentials =="
TESTS=$((TESTS+1))
if env -u SUPABASE_ACCESS_TOKEN -u SUPABASE_DB_PASSWORD "$VALIDATOR" --target-env test --map-file "$MAP" --actual-ref ofvfasdgdwkehdcjugnf >/dev/null 2>&1; then
  echo "FAIL: validator passed without protected env credentials"
else PASS=$((PASS+1)); fi

echo "== verify-workflows semantic check =="
TESTS=$((TESTS+1))
if python3 "$ROOT/ci/verify-workflows.py" >/dev/null 2>&1; then PASS=$((PASS+1)); else echo "FAIL: verify-workflows"; fi

echo
echo "RESULT: $PASS/$TESTS passed"
[[ "$PASS" -eq "$TESTS" ]]
