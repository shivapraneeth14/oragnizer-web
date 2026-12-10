#!/usr/bin/env bash
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$ROOT/ci/verify-ci-gate.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
TESTS=0; PASS=0
check_reject() { TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then echo "FAIL reject: $name"; else PASS=$((PASS+1)); fi; }
check_accept() { TESTS=$((TESTS+1)); local name="$1"; shift; if "$@" >/dev/null 2>&1; then PASS=$((PASS+1)); else echo "FAIL accept: $name"; fi; }

mkstub() { # $1=run_json $2=jobs_json
  mkdir -p "$TMP/bin"
  cat > "$TMP/bin/gh" <<GH
#!/usr/bin/env bash
if [[ "\$1" == "run" && "\$2" == "list" ]]; then echo '$1'; exit 0; fi
if [[ "\$1" == "run" && "\$2" == "view" ]]; then echo '$2'; exit 0; fi
exit 0
GH
  chmod +x "$TMP/bin/gh"
}

JOBS='[
 {"name":"Environment hygiene","conclusion":"success"},
 {"name":"Edge-function contract tests","conclusion":"success"},
 {"name":"TypeScript type check","conclusion":"success"},
 {"name":"Web automated tests","conclusion":"success"},
 {"name":"Vite build","conclusion":"success"},
 {"name":"Supabase migration lint","conclusion":"success"},
 {"name":"actionlint + shellcheck","conclusion":"success"},
 {"name":"Secret detection","conclusion":"success"}
]'
RUN='{"databaseId":1,"status":"completed","conclusion":"success","url":"u","event":"push","headBranch":"dev","headSha":"SHA","workflowName":"CI"}'

mkstub "$RUN" "$JOBS"
PATH="$TMP/bin:$PATH"

# accept
check_accept "test push dev" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/dev --event push --target-env test
# rejects
check_reject "test non-push event" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/dev --event pull_request --target-env test
check_reject "test wrong ref" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/main --event push --target-env test
check_reject "test tag" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/tags/v1 --event push --target-env test
check_reject "prod push not dispatch" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/main --event push --target-env production
check_reject "prod no confirm" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/main --event workflow_dispatch --target-env production
check_reject "prod wrong ref" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/dev --event workflow_dispatch --target-env production --confirm deploy-prod
check_reject "invalid target" env PATH="$TMP/bin:$PATH" "$GATE" --sha SHA --ref refs/heads/dev --event push --target-env staging
check_reject "missing sha" env PATH="$TMP/bin:$PATH" "$GATE" --sha "" --ref refs/heads/dev --event push --target-env test

echo "RESULT: $PASS/$TESTS passed"
[[ "$PASS" -eq "$TESTS" ]]
