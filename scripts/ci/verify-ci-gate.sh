#!/usr/bin/env bash
set -euo pipefail
# Independent commit-specific CI + migration-validation + authorization gate.
# Requires `gh`. Offline-testable by PATH stubs. Fail closed. No remote performed here except read-only `gh run`.
SHA=""; REF=""; EVENT=""; TARGET_ENV=""; CONFIRM=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --sha) SHA="${2:-}"; shift 2 ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --event) EVENT="${2:-}"; shift 2 ;;
    --target-env) TARGET_ENV="${2:-}"; shift 2 ;;
    --confirm) CONFIRM="${2:-}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done
fail() { echo "FAIL_CLOSED: $*" >&2; exit 1; }
[[ -n "$SHA" ]] || fail "missing --sha"
[[ -n "$REF" ]] || fail "missing --ref"
[[ -n "$EVENT" ]] || fail "missing --event"
[[ "$TARGET_ENV" =~ ^(test|production)$ ]] || fail "invalid target_env"
[[ "$REF" != refs/tags/* ]] || fail "tag refs cannot deploy"
command -v gh >/dev/null 2>&1 || fail "gh CLI not available"
command -v jq >/dev/null 2>&1 || fail "jq not available"

# Exact event + branch authorization.
if [[ "$TARGET_ENV" == "test" ]]; then
  [[ "$EVENT" == "push" ]] || fail "test deploy requires event=push"
  [[ "$REF" == "refs/heads/dev" ]] || fail "test deploy requires exactly refs/heads/dev"
elif [[ "$TARGET_ENV" == "production" ]]; then
  [[ "$EVENT" == "workflow_dispatch" ]] || fail "production deploy requires event=workflow_dispatch"
  [[ "$REF" == "refs/heads/main" ]] || fail "production deploy requires exactly refs/heads/main"
  [[ "$CONFIRM" == "deploy-prod" ]] || fail "production deploy requires confirm=deploy-prod"
fi

WORKFLOW="ci.yml"
WORKFLOW_NAME="CI"
if [[ "$TARGET_ENV" == "production" ]]; then BRANCH="main"; else BRANCH="dev"; fi

RUN_JSON="$(gh run list --workflow="$WORKFLOW" --branch="$BRANCH" --commit="$SHA" --event push --json databaseId,status,conclusion,url,event,headBranch,headSha,workflowName --limit 1 --jq '.[0]' 2>/dev/null || true)"
[[ -n "$RUN_JSON" && "$RUN_JSON" != "null" ]] || fail "no $WORKFLOW run found for commit $SHA on $BRANCH event=push"
RUN_ID="$(echo "$RUN_JSON" | jq -r .databaseId)"
[[ "$RUN_ID" != "null" && -n "$RUN_ID" ]] || fail "missing run id"
[[ "$(echo "$RUN_JSON" | jq -r .workflowName)" == "$WORKFLOW_NAME" ]] || fail "workflow name mismatch"
[[ "$(echo "$RUN_JSON" | jq -r .event)" == "push" ]] || fail "CI event must be push"
[[ "$(echo "$RUN_JSON" | jq -r .headBranch)" == "$BRANCH" ]] || fail "CI headBranch mismatch"
[[ "$(echo "$RUN_JSON" | jq -r .headSha)" == "$SHA" ]] || fail "stale CI headSha mismatch"
[[ "$(echo "$RUN_JSON" | jq -r .status)" == "completed" ]] || fail "CI not completed"
[[ "$(echo "$RUN_JSON" | jq -r .conclusion)" == "success" ]] || fail "CI conclusion not success"

JOBS_JSON="$(gh run view "$RUN_ID" --json jobs --jq '.jobs' 2>/dev/null || true)"
[[ -n "$JOBS_JSON" && "$JOBS_JSON" != "null" ]] || fail "missing jobs"

REQUIRED_JOBS=(
  "Environment hygiene"
  "Edge-function contract tests"
  "TypeScript type check"
  "Web automated tests"
  "Vite build"
  "Supabase migration lint"
  "actionlint + shellcheck"
  "Secret detection"
)

for job in "${REQUIRED_JOBS[@]}"; do
  C="$(echo "$JOBS_JSON" | jq -r --arg n "$job" '.[] | select(.name == $n) | .conclusion' | head -1)"
  [[ -n "$C" && "$C" != "null" ]] || fail "required job missing: $job"
  [[ "$C" == "success" ]] || fail "required job not success: $job conclusion=$C"
done

echo "OK: exact-SHA CI + Supabase migration lint + authorization verified"
