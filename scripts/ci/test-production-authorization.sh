#!/usr/bin/env bash
set -euo pipefail
# Offline production-approval + CI-authorization bypass regression.
WF=.github/workflows/deploy-supabase.yml
CALLER_PROD=.github/workflows/deploy-prod.yml
CALLER_TEST=.github/workflows/deploy-test.yml
GATE=scripts/ci/verify-ci-gate.sh
RESOLVER=scripts/ci/resolve-target-env.sh

[[ -f "$WF" && -f "$CALLER_PROD" && -f "$GATE" && -f "$RESOLVER" ]]

# 1. production target requires protected production environment binding
grep -q "environment: production" "$WF"
grep -q "environment: production" "$CALLER_PROD"
grep -q "production-gate" "$WF"
grep -q "production-gate" "$CALLER_PROD"
grep -q "environment: production" "$WF"

# 2. production-gate runs for production (not skipped) and is a prerequisite
grep -q "needs: \[verify-ci, production-gate\]" "$WF"
grep -q "needs: \[production-gate\]" "$CALLER_PROD"

# 3. cannot inject production via PR/tag/unknown event; reusable rechecks
grep -q "pull_request_target" "$RESOLVER"
grep -q "refs/tags/\*" "$RESOLVER"
grep -q 'event.*push\|workflow_dispatch' "$RESOLVER"
grep -q 'production deploy requires event=workflow_dispatch' "$GATE"
grep -q 'production deploy requires exactly refs/heads/main' "$RESOLVER"
grep -q 'production deploy requires confirm=deploy-prod' "$RESOLVER"

# 4. exact-SHA + event + required migration
grep -q 'headSha' "$GATE"
grep -q 'event.*push\|"event"' "$GATE"
grep -q 'Supabase migration lint' "$GATE"
grep -q 'conclusion.*success\|conclusion=="success"' "$GATE"

# 5. test caller cannot target production; production caller cannot target test
grep -q 'target_env: test' "$CALLER_TEST"
grep -q 'target_env: production' "$CALLER_PROD"
if grep -nE 'target_env:\s*production' "$CALLER_TEST"; then echo 'test caller targets production'; exit 1; fi
if grep -nE 'target_env:\s*test' "$CALLER_PROD"; then echo 'prod caller targets test'; exit 1; fi

echo "PRODUCTION AUTHORIZATION STATIC CHECKS PASSED"
