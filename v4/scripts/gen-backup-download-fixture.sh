#!/bin/bash
# The backup-download fixture (plan §5 Phase 5 S6b.1, D259/D262): what v3 answers for
# `GET /backup.zip` and `HEAD /backup.zip`, captured over HTTP from a migrated and seeded install whose
# catalogue `backup-download-state.php` wrote.
#
#     v4/scripts/gen-backup-download-fixture.sh          # regenerate test/fixtures/php-backup-download.json
#     v4/scripts/gen-backup-download-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the archive is v3's own `Backups::create()`, read back entry by entry, and the
# headers (Content-Type, Content-Disposition, Content-Length, Cache-Control) and the filename's stamp
# are answers rather than shapes. None of it is wrong if v3 answered it.
#
# **The zip's container bytes cannot be compared, and are not captured as bytes.** Two reasons, both
# measured and both v3's own: every entry carries the temp file's mtime, so two runs a few seconds
# apart differ (D214), and v4's DEFLATE is workerd's zlib rather than libzip's, so even the same second
# gives different compressed bytes (`zip.ts`'s header names the same delta). The fixture therefore
# stores what a zip reader reports — each entry's name, method, uncompressed size, crc32 and order —
# and `backup.json`'s text, which is compared byte for byte. `Content-Length` is captured as evidence
# that v3 sends one; the number is libzip's and a case compares v4's header with v4's own body instead.
#
# **The clock is pinned to the stored form** (`2026-01-02 10:00:00`, not an ISO instant): v3's
# `Clock::now()` answers `APOTHEKE_CLOCK` verbatim, so the dump's `created_at` is that string, and the
# filename's stamp is the same digits in the app's zone. With `TZ=UTC` both are 10:00 — and the test
# passes v4 `2026-01-02T10:00:00Z`, which is the same instant and the same stored string.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, `curl` and `jq`. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-backup-download.json"
PORT=${PORT:-8107}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "backup-download" "v4/scripts/gen-backup-download-fixture.sh"
fi

for tool in "$PHP" curl jq; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file the answers below are derived from.
SOURCES=(
  "modules/Backup/Controllers/BackupController.php"
  "modules/Backup/Backups.php"
  "modules/Backup/StoredBackups.php"
  "modules/Core/Http/StreamedResponse.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Catalog/Calendar.php"
  "modules/Core/Libraries/Clock.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
)

CAP=$(mktemp -d /tmp/apotheke-backup-download.XXXXXX)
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

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=UTC \
  APOTHEKE_CLOCK="2026-01-02 10:00:00" CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/backup-download-state.php" catalogue >/dev/null
"$PHP" "$ROOT/v4/scripts/api-fixture-state.php" user gus guest active >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"

fresh_jar() {
  printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$1"
}
sign_in() { # <jar> <user>
  local token
  token=$(curl -sS -b "$1" -c "$1" "$ORIGIN/api/v1/session" | jq -r '.csrf_token')
  curl -sS -o /dev/null -b "$1" -c "$1" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
    -H "X-CSRF-Token: $token" --data-raw '{"username":"'"$2"'","password":"'"$PASSWORD"'"}' \
    "$ORIGIN/api/v1/session"
}
get() { # <name> <jar> <path>
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN" "$ORIGIN$3"
}
head_() { # <name> <jar> <path>
  curl -sS -I -D "$CAP/$1.headers" -o /dev/null -b "$2" -c "$2" -H "Origin: $ORIGIN" "$ORIGIN$3"
}

ANON="$CAP/anon.jar"
ADMIN="$CAP/admin.jar"
GUS="$CAP/gus.jar"
fresh_jar "$ANON"
fresh_jar "$ADMIN"
fresh_jar "$GUS"

get signed_out "$ANON" /backup.zip

sign_in "$ADMIN" admin
get archive "$ADMIN" /backup.zip
head_ head "$ADMIN" /backup.zip

# The rows the capture's archive was made of, for the test to seed rather than re-derive.
"$PHP" "$ROOT/v4/scripts/backup-download-state.php" dump "$CAP/seed.json" >/dev/null

# The empty catalogue: the same route, the same headers, a smaller archive.
"$PHP" "$ROOT/v4/scripts/backup-download-state.php" empty >/dev/null
get empty "$ADMIN" /backup.zip

# A signed-in account the `backup` permission is not for: the filter's 403 page.
sign_in "$GUS" gus
get denied "$GUS" /backup.zip

# The zips read back the way a client reads them, by PHP's own ZipArchive.
"$PHP" -r '
  $out = [];
  foreach (["archive", "empty"] as $name) {
    $path = $argv[1] . "/" . $name . ".body";
    $zip = new ZipArchive();
    if ($zip->open($path, ZipArchive::RDONLY) !== true) { fwrite(STDERR, "cannot open $path\n"); exit(1); }
    $entries = [];
    for ($i = 0; $i < $zip->numFiles; $i++) {
      $stat = $zip->statIndex($i);
      $entries[] = [
        "name" => $stat["name"],
        "method" => $stat["comp_method"],
        "size" => $stat["size"],
        "compressed" => $stat["comp_size"],
        "crc" => sprintf("%08x", $stat["crc"]),
      ];
    }
    $json = $zip->getFromName("backup.json");
    $zip->close();
    $out[$name] = ["entries" => $entries, "backup_json" => $json];
  }
  file_put_contents($argv[2], json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
' "$CAP" "$CAP/zip.json"

node "$ROOT/v4/scripts/gen-backup-download-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
