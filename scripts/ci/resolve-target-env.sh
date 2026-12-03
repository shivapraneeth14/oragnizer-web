#!/usr/bin/env bash
set -euo pipefail
# Fail-closed CI/CD target environment resolver.
# Uses EXACT full git refs and rejects tag refs, pull_request_target, and unknown contexts.
EVENT=""; REF=""; CONFIRM=""; DEPLOY_KIND="none"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --event) EVENT="${2:-}"; shift 2 ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --base-ref) shift 2 ;;
    --confirm) CONFIRM="${2:-}"; shift 2 ;;
    --deploy-kind) DEPLOY_KIND="${2:-}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done
fail() { echo "FAIL_CLOSED: $*" >&2; exit 1; }

[[ -n "$EVENT" ]] || fail "missing --event"
[[ -n "$REF" ]] || fail "missing --ref"
[[ "$DEPLOY_KIND" =~ ^(none|supabase-test|supabase-prod)$ ]] || fail "invalid --deploy-kind=$DEPLOY_KIND"

# Reject tag refs always.
if [[ "$REF" == refs/tags/* ]]; then fail "tag refs are not authorized for CI/deploy contexts: $REF"; fi

case "$EVENT" in
  pull_request_target) fail "pull_request_target is not an authorized context" ;;
  pull_request)
    # PRs are validation-only; never deploy; no production secrets.
    [[ "$DEPLOY_KIND" == "none" ]] || fail "deploy not allowed for event=$EVENT"
    # PRs are validation-only; no deploy; no production secrets. PR ref identity is not authorized for anything.
    TARGET_ENV="ci-validation"; DEPLOY_ALLOWED="false"; SECRET_CLASS="synthetic"; RAZORPAY_MODE="test"; REQUIRE_PROD_APPROVAL="false" ;;
  push)
    [[ "$REF" == refs/heads/* ]] || fail "push requires exact full branch ref refs/heads/*, got $REF"
    # Reject nested names; only exact dev/main are deploy-authorized.
    if [[ "$REF" == "refs/heads/dev" ]]; then
      if [[ "$DEPLOY_KIND" == "supabase-test" ]]; then
        TARGET_ENV="test"; DEPLOY_ALLOWED="true"; SECRET_CLASS="test"; RAZORPAY_MODE="test"; REQUIRE_PROD_APPROVAL="false"
      elif [[ "$DEPLOY_KIND" == "none" ]]; then
        TARGET_ENV="test"; DEPLOY_ALLOWED="false"; SECRET_CLASS="synthetic"; RAZORPAY_MODE="test"; REQUIRE_PROD_APPROVAL="false"
      else fail "push to dev cannot deploy kind=$DEPLOY_KIND"; fi
    elif [[ "$REF" == "refs/heads/main" ]]; then
      [[ "$DEPLOY_KIND" == "none" ]] || fail "push to main cannot deploy; production deploy requires workflow_dispatch"
      TARGET_ENV="ci-validation"; DEPLOY_ALLOWED="false"; SECRET_CLASS="synthetic"; RAZORPAY_MODE="test"; REQUIRE_PROD_APPROVAL="false"
    else
      [[ "$DEPLOY_KIND" == "none" ]] || fail "unauthorized deploy ref=$REF"
      TARGET_ENV="ci-validation"; DEPLOY_ALLOWED="false"; SECRET_CLASS="synthetic"; RAZORPAY_MODE="test"; REQUIRE_PROD_APPROVAL="false"
    fi ;;
  workflow_dispatch)
    if [[ "$DEPLOY_KIND" == "supabase-prod" ]]; then
      [[ "$REF" == "refs/heads/main" ]] || fail "production deploy requires exactly refs/heads/main"
      [[ "$CONFIRM" == "deploy-prod" ]] || fail "production deploy requires confirm=deploy-prod"
      TARGET_ENV="production"; DEPLOY_ALLOWED="true"; SECRET_CLASS="production"; RAZORPAY_MODE="live"; REQUIRE_PROD_APPROVAL="true"
    else fail "workflow_dispatch deploy-kind=$DEPLOY_KIND not authorized"; fi ;;
  *) [[ "$DEPLOY_KIND" == "none" ]] || fail "unauthorized event=$EVENT for deploy"; fail "unauthorized or unknown event=$EVENT ref=$REF" ;;
esac

printf 'target_env=%s\n' "$TARGET_ENV"
printf 'deploy_allowed=%s\n' "$DEPLOY_ALLOWED"
printf 'secret_class=%s\n' "$SECRET_CLASS"
printf 'razorpay_mode=%s\n' "$RAZORPAY_MODE"
printf 'require_prod_approval=%s\n' "$REQUIRE_PROD_APPROVAL"
