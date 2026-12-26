#!/usr/bin/env bash
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/ci/delete-obsolete-functions.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
TESTS=0; PASS=0
check_reject(){ TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then echo "FAIL reject: $name"; else PASS=$((PASS+1)); fi; }
check_accept(){ TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then PASS=$((PASS+1)); else echo "FAIL accept: $name"; fi; }

mkstub(){ # $1 list_stdout $2 list_exit $3 delete_exit $4 list_stderr
  mkdir -p "$TMP/bin"
  local list_out="$1" list_exit="$2" delete_exit="$3"
  cat > "$TMP/bin/supabase" <<SH
#!/usr/bin/env bash
if [[ "\$1" == "functions" && "\$2" == "list" ]]; then
  printf '%s' '$list_out'
  exit $list_exit
fi
if [[ "\$1" == "functions" && "\$2" == "delete" ]]; then
  echo "\$3" >> "$TMP/deleted"
  exit $delete_exit
fi
exit 0
SH
  chmod +x "$TMP/bin/supabase"
}

REF=synthetic-project-ref

# valid empty -> accept, no deletion
mkstub '[]' 0 0
check_accept "missing functions (empty array)" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"
[[ ! -f "$TMP/deleted" ]] || { echo "FAIL deleted on empty"; exit 1; }

# valid one obsolete -> delete
mkstub '[{"name":"withdraw-wallet"}]' 0 0
check_accept "valid obsolete + delete" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"
grep -q withdraw-wallet "$TMP/deleted" || { echo "FAIL not deleted"; exit 1; }

# listing failure -> reject, no delete
mkstub '[]' 1 0
check_reject "listing failure" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# invalid JSON -> reject
mkstub 'not-json' 0 0
check_reject "invalid JSON" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# not array -> reject
mkstub '{}' 0 0
check_reject "not array" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# invalid schema (missing name) -> reject
mkstub '[{"foo":"x"}]' 0 0
check_reject "invalid schema" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# deletion failure -> reject
mkstub '[{"name":"withdraw-wallet"}]' 0 1
check_reject "deletion failure" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# a deployed function nobody has in the repository -> reject; a known one -> accept
mkstub '[{"name":"left-behind"}]' 0 0
check_reject "unknown deployed function" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"
mkstub '[{"name":"create-payment"}]' 0 0
check_accept "deployed function from this repository" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref "$REF"

# missing project ref
check_reject "missing project ref" env PATH="$TMP/bin:$PATH" "$SCRIPT" --project-ref ""

echo "RESULT: $PASS/$TESTS passed"
[[ "$PASS" -eq "$TESTS" ]]
