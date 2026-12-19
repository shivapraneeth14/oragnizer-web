#!/usr/bin/env bash
set -euo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "test" && "$ENV_NAME" != "prod" ]]; then
  echo "Usage: ./scripts/switch-supabase.sh <test|prod>" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY_FILE="$REPO_ROOT/scripts/.env.google-maps"

if [[ -f "$KEY_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$KEY_FILE"
  set +a
fi

if [[ "$ENV_NAME" == "test" ]]; then
  URL="https://ofvfasdgdwkehdcjugnf.supabase.co"
  ANON="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9mdmZhc2RnZHdrZWhkY2p1Z25mIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU1OTkxNDcsImV4cCI6MjEwMTE3NTE0N30.oaxiWOFClGzO1WqBihmLoZV69soVpfMv6gtUMnMakxY"
  APP_URL="https://cluvo-git-dev-shiva-praneeths-projects.vercel.app"
  GOOGLE_KEY="${GOOGLE_MAPS_API_KEY_TEST:-}"
  KEY_VAR="GOOGLE_MAPS_API_KEY_TEST"
else
  URL="https://vdxspyumkvwawmqwfkzr.supabase.co"
  ANON="sb_publishable_phag39UwA63y44O1703IkA_Ky6ebjwV"
  APP_URL="https://cluvo-nu.vercel.app"
  GOOGLE_KEY="${GOOGLE_MAPS_API_KEY_PROD:-}"
  KEY_VAR="GOOGLE_MAPS_API_KEY_PROD"
fi

if [[ -z "$GOOGLE_KEY" ]]; then
  echo "Missing $KEY_VAR. Add it to the gitignored $KEY_FILE (or export it) before switching." >&2
  exit 1
fi

cat > "$REPO_ROOT/apps/organizer-web/.env" <<EOF
VITE_SUPABASE_URL=$URL
VITE_SUPABASE_ANON_KEY=$ANON

VITE_APP_DEEPLINK_BASE=chigzo://
VITE_APP_URL=$APP_URL
VITE_GOOGLE_MAPS_API_KEY=$GOOGLE_KEY
EOF

cat > "$REPO_ROOT/apps/admin-web/.env" <<EOF
VITE_SUPABASE_URL=$URL
VITE_SUPABASE_ANON_KEY=$ANON
EOF

echo "organizer-web + admin-web -> $URL ($ENV_NAME)"
echo
echo "Flutter local run:"
echo "  flutter run -d chrome --dart-define=SUPABASE_URL=$URL --dart-define=SUPABASE_ANON_KEY=$ANON"
