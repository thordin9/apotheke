#!/bin/bash
# The export fixture (plan §5 Phase 5 S5a, D248): what v3 answers for `GET /export.csv`, captured over
# HTTP from a migrated and seeded install whose catalogue `export-fixture-state.php` wrote.
#
#     v4/scripts/gen-export-fixture.sh          # regenerate test/fixtures/php-export.csv + .json
#     v4/scripts/gen-export-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the file is compared byte for byte — the UTF-8 BOM, the twenty-column header, every
# cell through `CsvCells::protect()`, `fputcsv()`'s quoting with `\` as the escape character and the
# final newline — and none of that is wrong if v3 wrote it. The item names are chosen to make the
# quoting visible (a comma, a double quote, a backslash, a leading `=` and a leading `'=`), and the
# rows include items with no location and no category so the NULL-LAST ordering is in the file.
#
# Two states: `export` is the catalogue, `empty` is the same database with every item gone — the
# BOM-plus-header file v3 answers for an empty library. `head` is the same request as `head`, kept for
# the headers a HEAD carries.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, `curl` and `jq`. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_CSV="$ROOT/v4/test/fixtures/php-export.csv"
OUT_JSON="$ROOT/v4/test/fixtures/php-export.json"
PORT=${PORT:-8105}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "export" "v4/scripts/gen-export-fixture.sh"
fi

for tool in "$PHP" curl jq; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file the bytes below are derived from.
SOURCES=(
  "modules/ImportExport/CsvCells.php"
  "modules/ImportExport/CsvExport.php"
  "modules/ImportExport/Controllers/ImportController.php"
  "modules/Core/Libraries/Text.php"
  "modules/Catalog/Calendar.php"
  "modules/Core/Http/StreamedResponse.php"
  "modules/Core/Http/SecurityPolicy.php"
  "app/Config/Routes.php"
)

CAP=$(mktemp -d /tmp/apotheke-export-fixture.XXXXXX)
DATA="$CAP/data"
JAR="$CAP/jar"
SERVER_LOG="$CAP/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${KEEP_CAPTURE:-}" = "1" ]; then echo "capture kept: $CAP" >&2; else rm -rf "$CAP"; fi
}
trap cleanup EXIT

# `today` comes from the clock, so it is pinned: 2026-01-02T10:00:00Z is 12:00 in Europe/Athens.
export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=Europe/Athens \
  CURRENCY=EUR APOTHEKE_CLOCK=2026-01-02T10:00:00Z CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/export-fixture-state.php" catalogue >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
TOKEN=""
# The consent cookie the app asks for before anything else (`apotheke_consent=v1`).
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$JAR"

get() { # <name> <path>
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" "$ORIGIN$2"
}
head() { # <name> <path>
  # `-I` writes the response headers twice when both `-D` and `-o` are given, so the body is
  # discarded here: a HEAD's answer is its headers and nothing else.
  curl -sS -I -D "$CAP/$1.headers" -o /dev/null -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" "$ORIGIN$2"
}

# The guest's answer, before any session exists: the permission filter's own refusal.
get guest /export.csv

# Sign in as v3's admin, the way a client does: read the token, then post the credentials.
get session /api/v1/session
TOKEN=$(jq -r '.csrf_token' "$CAP/session.body")
curl -sS -o /dev/null -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -H "X-CSRF-Token: $TOKEN" --data-raw '{"username":"admin","password":"'"$PASSWORD"'"}' \
  "$ORIGIN/api/v1/session"

get export /export.csv
head head /export.csv

# The empty library: the same route with every item gone.
"$PHP" "$ROOT/v4/scripts/export-fixture-state.php" empty >/dev/null
get empty /export.csv

node "$ROOT/v4/scripts/gen-export-fixture.mjs" "$CAP" "$OUT_CSV" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
