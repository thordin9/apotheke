#!/bin/bash
# The `/backup` page fixture (plan §5 Phase 5 S6b.3, D275): what v3 prints for the page, its dry run
# and the expired-confirm page, captured over HTTP from a migrated and seeded install, plus the one
# state that cannot be captured over HTTP (hosted) rendered from `BackupView` with a `Page` stub.
#
#     v4/scripts/gen-backup-page-fixture.sh          # regenerate test/fixtures/php-backup.json
#     v4/scripts/gen-backup-page-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the page is 144 lines of HTML with a specific whitespace run, and the preview's
# numbers, its warning and the formatted date are answers. None of it is wrong if v3 answered it.
#
# Pinned state, and why each pin exists:
#   * `APOTHEKE_CLOCK="2026-01-02 10:00:00"` (the stored form v3's `Clock::now()` answers verbatim) —
#     the archive's `created_at` and the page's `Backup from …` line.
#   * `TZ=Europe/Athens` — the date is printed in the app's zone, so the pin exercises the conversion
#     (10:00 UTC is 12:00 in Athens in January) rather than agreeing by accident.
#   * the CSRF token is v3's own, read out of the page and written into the fixture as `<csrf>`, the
#     same normalisation `php-html.json` uses; the upload id is normalised to `<id>`.
#   * every asset's mtime is pinned to 0 before rendering, exactly as `gen-html-fixtures.sh` does, so
#     the `?v=` cache keys are a function of the committed bytes.
#
# **`hosted` is a fragment, not a route.** `Restorer::hosted()` is `Writes::onD1($this->db)`, and the
# capture box runs the SQLite driver; the state is therefore rendered by
# `v4/scripts/backup-page-state.php hosted` and the fixture records that it is a `<main>` fragment.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, plus `curl`. Point `PHP` at the binary
# when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-backup.json"
PORT=${PORT:-8114}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "backup-page" "v4/scripts/gen-backup-page-fixture.sh"
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

SOURCES=(
  "modules/Backup/Controllers/BackupController.php"
  "modules/Backup/Views/BackupView.php"
  "modules/Backup/Backups.php"
  "modules/Backup/Restorer.php"
  "modules/Backup/StoredBackups.php"
  "modules/Activity/Views/ActivityView.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Libraries/Clock.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
  "public/assets/app.css"
  "public/assets/app.js"
  "public/assets/theme.js"
  "public/assets/icon.svg"
  "public/assets/favicon.svg"
  "public/assets/favicon.ico"
  "public/assets/apple-touch-icon.png"
)

CAP=$(mktemp -d /tmp/apotheke-backup-page.XXXXXX)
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

find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=Europe/Athens \
  APOTHEKE_CLOCK="2026-01-02 10:00:00" CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/api-fixture-state.php" user gus guest active >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$JAR"

token=$(curl -sS -b "$JAR" -c "$JAR" "$ORIGIN/api/v1/session" | "$PHP" -r '$j=json_decode(stream_get_contents(STDIN),true); echo $j["csrf_token"] ?? "";')
curl -sS -o /dev/null -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -H "X-CSRF-Token: $token" --data-raw '{"username":"admin","password":"'"$PASSWORD"'"}' \
  "$ORIGIN/api/v1/session"

get() { # <name> <path>
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" "$ORIGIN$2"
}
post_form() { # <name> <path> [extra -F args…]
  local name=$1 path=$2
  shift 2
  curl -sS -D "$CAP/$name.headers" -o "$CAP/$name.body" -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" \
    -F "csrf=$csrf" "$@" "$ORIGIN$path"
}

# 1. The default state: no catalogue rows, no kept backups. Every count is 0, so the page is a
#    function of the view alone rather than of the seed's idea of a demo catalogue.
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" empty >/dev/null
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" counts >"$CAP/counts-empty.json"
get default /backup
csrf=$(grep -o 'name="csrf" value="[a-f0-9]*"' "$CAP/default.body" | head -1 | sed 's/.*value="//; s/"//')

# 2. The preview: an archive made from one item with one photo row whose file is absent (so the dry
#    run warns), then a second item added AFTER the archive, so "Now" and "In backup" differ.
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" one >/dev/null
( cd "$CAP" && "$PHP" "$ROOT/bin/backup.php" "$CAP/small.zip" >/dev/null )
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" two >/dev/null
post_form preview /backup/restore -F "backup=@$CAP/small.zip;type=application/zip"

# 3. The expired confirm: a token that names no file answers 410 with v3's sentence.
post_form expired /backup/restore/confirm -F "token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

# 4. The counts the later captures were asked from (the test seeds the same numbers).
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" counts >"$CAP/counts.json"

# 5. The hosted state: the view with $hosted = true, which `Writes::onD1()` cannot be here.
"$PHP" "$ROOT/v4/scripts/backup-page-state.php" hosted >"$CAP/hosted.body"

node "$ROOT/v4/scripts/gen-backup-page-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
