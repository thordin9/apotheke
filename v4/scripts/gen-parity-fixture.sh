#!/bin/bash
# The parity fixture (plan §5 P7.2, D540): boots the PHP app on a temp data dir and runs
# `gen-parity-fixture.mjs` against it.
#
#     v4/scripts/gen-parity-fixture.sh          # regenerate test/fixtures/php-parity.json
#     v4/scripts/gen-parity-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# The state is a fresh installation: `apotheke:migrate` then `apotheke:seed`, an admin signed in with
# `APP_PASSWORD`, `APOTHEKE_CLOCK=2026-06-15 09:00:00` and `TZ=UTC` — the same environment the v4 side
# runs in (`wrangler.jsonc` sets `TZ: UTC` and leaves `PUBLIC_URL` empty). No state file writes anything: the steps themselves are the
# state (the save changes `app_name`, and the export afterwards is read to prove it).
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`. Point `PHP` at the binary when `php` is not on
# PATH (`PHP=/tmp/phpbulk/php` on this box).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PORT=${PORT:-8098}
APP_PASSWORD=${APP_PASSWORD:-fixture-password}
CLOCK=${CLOCK:-2026-06-15 09:00:00}

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/gen-parity-fixture.mjs" --check
fi

if [ -n "${CI:-}" ] || [ -n "${GITHUB_ACTIONS:-}" ]; then
  echo "gen-parity-fixture.sh never runs in CI: CI runs it with --check (hashes only)." >&2
  exit 1
fi

command -v "$PHP" >/dev/null || { echo "missing $PHP" >&2; exit 1; }

DATA=${FIXTURE_DATA_DIR:-$(mktemp -d)}
mkdir -p "$DATA/data"
SERVER_LOG="$DATA/server.log"
cleanup() { [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true; }
trap cleanup EXIT

export DATA_DIR="$DATA/data"
export DB_DRIVER=sqlite
export APP_PASSWORD APOTHEKE_CLOCK="$CLOCK" TZ=UTC
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT" APP_PASSWORD="$APP_PASSWORD" \
  PHP_VERSION=$("$PHP" -r 'echo PHP_VERSION;') \
  node "$ROOT/v4/scripts/gen-parity-fixture.mjs"

node "$ROOT/v4/scripts/gen-parity-fixture.mjs" --check
