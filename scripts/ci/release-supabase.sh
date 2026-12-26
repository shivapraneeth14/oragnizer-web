#!/usr/bin/env bash
# Releases the database and the edge functions in the order add -> switch -> remove
# (DEP-04). Migrations named *_retire_* remove things the running functions may
# still use, so those that only remove are applied after the new functions are live.
# Usage: release-supabase.sh --project-ref <ref>   (the project must be linked)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
PROJECT_REF=""
[[ "${1:-}" == "--project-ref" ]] && PROJECT_REF="${2:-}"
fail() { echo "FAIL_CLOSED: $*" >&2; exit 1; }
[[ -n "$PROJECT_REF" ]] || fail "missing --project-ref"

# A query that must return no rows. A query that cannot run also stops the release.
check() {
  local out
  out="$(supabase db query --linked --output json -f "$1")" || fail "$1 could not run"
  jq -e 'if type == "object" then .rows else . end | type == "array"' <<<"$out" >/dev/null || fail "$1 gave no readable answer"
  if [[ "$(jq 'if type == "object" then .rows else . end | length' <<<"$out")" != "0" ]]; then
    jq -r 'if type == "object" then .rows else . end | .[] | map(tostring) | join(": ")' <<<"$out" >&2
    fail "$1 found problems (listed above)"
  fi
  echo "[OK] $1"
}

# Secrets the functions cannot work without. Names only.
SECRETS="$(supabase secrets list --project-ref "$PROJECT_REF" --output json | jq -r '.[].name')" || fail "secrets could not be listed"
for name in APP_ENV RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET RECONCILE_SECRET PURGE_SECRET \
  ALLOWED_ORIGINS CLOUDINARY_API_KEY CLOUDINARY_API_SECRET CLOUDINARY_CLOUD_NAME CLOUDINARY_ROOT_FOLDER CLOUDINARY_UPLOAD_PRESET; do
  grep -qx "$name" <<<"$SECRETS" || fail "secret $name is not set"
done

check scripts/ci/precheck.sql

PLAN="$(supabase db push --include-all --linked --dry-run 2>&1)" || { echo "$PLAN" >&2; fail "migration plan failed"; }
echo "$PLAN"
HELD="$(mktemp -d)"
restore() { find "$HELD" -name '*.sql' -exec mv {} supabase/migrations/ \;; }
trap restore EXIT
while read -r file; do
  [[ -n "$file" ]] || continue
  # One that also defines something must keep its place: applied last, it would
  # put an old version back over what later migrations made of it.
  grep -qiE '^[[:space:]]*(create|alter|update|insert)[[:space:]]' "supabase/migrations/$file" && continue
  mv "supabase/migrations/$file" "$HELD/"
done < <(grep -oE '[0-9]{12}_retire_[a-z0-9_]+\.sql' <<<"$PLAN" | sort -u)

supabase db push --include-all --linked --yes
supabase functions deploy --project-ref "$PROJECT_REF"
restore
supabase db push --include-all --linked --yes
scripts/ci/delete-obsolete-functions.sh --project-ref "$PROJECT_REF"
check scripts/ci/postcheck.sql
