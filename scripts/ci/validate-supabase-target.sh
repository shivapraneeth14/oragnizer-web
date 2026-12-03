#!/usr/bin/env bash
set -euo pipefail
# Fail-closed Supabase deploy target validator.
# Uses a TRUSTED environment-to-project mapping (scripts/ci/env-map.json).
# Does NOT trust caller-supplied actual+expected refs, and does NOT take secrets via argv.
fail() { echo "FAIL_CLOSED: $*" >&2; exit 1; }

TARGET_ENV=""
MAP_FILE="scripts/ci/env-map.json"
ACTUAL_REF=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-env) TARGET_ENV="${2:-}"; shift 2 ;;
    --map-file) MAP_FILE="${2:-}"; shift 2 ;;
    --actual-ref) ACTUAL_REF="${2:-}"; shift 2 ;;   # actual ref from protected env var, not a caller input
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ "$TARGET_ENV" =~ ^(test|production)$ ]] || fail "target_env must be test or production (got: ${TARGET_ENV:-<empty>})"
[[ -f "$MAP_FILE" ]] || fail "trusted map missing: $MAP_FILE"

# Derive EXPECTED ref from trusted map keyed by target_env; reject unknown env.
EXPECTED_REF="$(python3 - "$MAP_FILE" "$TARGET_ENV" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
env = sys.argv[2]
if env not in data or not isinstance(data[env], dict):
    sys.exit(3)
ref = data[env].get("supabase_project_ref", "")
print(ref)
sys.exit(0 if ref else 4)
PY
)" || fail "no trusted supabase_project_ref for target_env=$TARGET_ENV"

[[ -n "$EXPECTED_REF" ]] || fail "trusted expected ref empty for target_env=$TARGET_ENV"
[[ -n "$ACTUAL_REF" ]] || fail "missing actual project ref (protected env var) for target_env=$TARGET_ENV"
[[ "$ACTUAL_REF" == "$EXPECTED_REF" ]] || fail "project-ref mismatch for target_env=$TARGET_ENV"

# Required protected env-scoped deployment credentials must be present (never printed, never argv).
[[ -n "${SUPABASE_ACCESS_TOKEN:-}" ]] || fail "missing SUPABASE_ACCESS_TOKEN (protected env-scoped)"
[[ -n "${SUPABASE_DB_PASSWORD:-}" ]] || fail "missing SUPABASE_DB_PASSWORD (protected env-scoped)"

echo "OK: supabase target validated for $TARGET_ENV"
