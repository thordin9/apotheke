#!/bin/bash
# The restore-media fixture (plan §5 Phase 5 S3e, D276): a **real v3 backup** that carries media, and
# what v3's own restore made of it.
#
#     v4/scripts/gen-restore-media-fixture.sh          # regenerate test/fixtures/php-restore-media.json
#     v4/scripts/gen-restore-media-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the media half of `Restorer::restoreLocked()` writes files, and the question a case has
# to answer is not "did a function get called" but "are these the objects v3 would have written, with
# these bytes, and are these the sentences v3 would have printed". So the archive is made by v3's own
# `Backups::create()` (over the files and rows `restore-media-fixture.php` writes), the restore is run by
# v3's own `php bin/restore.php --yes` into a second, freshly migrated install, and the fixture keeps
# the archive plus v3's answer and the directory that restore left behind.
#
# **Two edits to the archive, both named in the fixture.** `Backups::create()` never writes the two
# states D276 and `Restorer::restoreOriginals()` branch on, so the capture makes them by editing v3's
# archive with v3's own `ZipArchive`: it deletes `thumbs/<the no-thumbnail photo>` (D276: a photo the
# restore must keep and whose thumbnail it must not draw), and it appends one entry to
# `originals/index.json` — a served photo whose camera file the archive does not carry (`:1263`'s
# sentence). Everything else is v3's, entry for entry.
#
# **The clock.** `APOTHEKE_CLOCK` pins `backup.json`'s `created_at` to the stored form
# (`2026-01-02 10:00:00`) with `TZ=UTC`, as the other backup fixtures do; the restore's own `created_at`
# values are the same string on both runtimes. Nothing else in the answers is time-dependent.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3`, `zip` and `gd`, `curl`, `jq` and `node`. Point `PHP`
# at the binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-restore-media.json"
PORT=${PORT:-8111}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "restore-media" "v4/scripts/gen-restore-media-fixture.sh"
fi

for tool in "$PHP" curl jq node; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") && function_exists("imagecreatetruecolor") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3, zip and gd extensions (what v3 restores with)" >&2; exit 1; }

# Every file the answers below are derived from.
SOURCES=(
  "modules/Backup/Restorer.php"
  "modules/Backup/Backups.php"
  "modules/Backup/JsonReader.php"
  "modules/Catalog/Items/Attachments.php"
  "modules/Media/ImageStore.php"
  "modules/Core/Storage/LocalStorage.php"
  "modules/Core/Libraries/Clock.php"
  "modules/Core/Exceptions/UserError.php"
  "modules/Backup/Commands/BackupCli.php"
  "modules/Core/Database/Writes.php"
  "migrations/0003_item_photos.php"
  "migrations/0014_attachments.php"
)

CAP=$(mktemp -d /tmp/apotheke-restore-media.XXXXXX)
SRC="$CAP/source"
DST="$CAP/target"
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

# --- the source install: v3's own files and rows, then v3's own zip -------------------------------
export DATA_DIR="$SRC" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=UTC \
  APOTHEKE_CLOCK="2026-01-02 10:00:00" CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
NAMES=$("$PHP" "$ROOT/v4/scripts/restore-media-fixture.php" catalogue)
PHOTO=$(echo "$NAMES" | jq -r .photo)
PHOTO_NO_THUMB=$(echo "$NAMES" | jq -r .photo_no_thumb)
BASE_MISSING=$(printf 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.jpg')
"$PHP" "$ROOT/v4/scripts/api-fixture-state.php" user gus guest active >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$JAR"
TOKEN=$(curl -sS -b "$JAR" -c "$JAR" "$ORIGIN/api/v1/session" | jq -r '.csrf_token')
curl -sS -o /dev/null -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -H "X-CSRF-Token: $TOKEN" --data-raw '{"username":"admin","password":"'"$PASSWORD"'"}' \
  "$ORIGIN/api/v1/session"
curl -sS -o "$CAP/v3.zip" -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" "$ORIGIN/backup.zip"
kill "$SERVER_PID" 2>/dev/null || true
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=

# --- the two edits v3's writer never makes ------------------------------------------------------
SERVED_ORPHAN=$(echo "$NAMES" | jq -r .served_not_in_rows)
BASE_ORPHAN=$(echo "$NAMES" | jq -r .original_orphan)
"$PHP" "$ROOT/v4/scripts/restore-media-fixture.php" edit "$CAP/v3.zip" "$CAP/archive.zip" \
  "$BASE_MISSING" "$PHOTO_NO_THUMB" "$BASE_ORPHAN" "$SERVED_ORPHAN" "$SRC/originals/$BASE_ORPHAN" >"$CAP/edits.json"
"$PHP" "$ROOT/v4/scripts/restore-media-fixture.php" describe "$CAP/archive.zip" "$CAP/entries.json"
# The rebuilt archive is what travels; this asserts the two edits landed.
"$PHP" -r '
  $zip = new ZipArchive();
  if ($zip->open($argv[1], ZipArchive::RDONLY) !== true) { fwrite(STDERR, "cannot open\n"); exit(1); }
  $photo = $argv[2];
  $must = ["images/" . $photo, "images/" . $argv[3], "originals/index.json"];
  foreach ($must as $name) {
    if ($zip->locateName($name) === false) { fwrite(STDERR, "the archive lost $name\n"); exit(1); }
  }
  if ($zip->locateName("thumbs/" . $photo) !== false) { fwrite(STDERR, "the thumbnail is still there\n"); exit(1); }
  $index = json_decode((string) $zip->getFromName("originals/index.json"), true);
  if (!isset($index[$argv[4]]) || $index[$argv[4]] !== $argv[5]) { fwrite(STDERR, "the index edit did not land\n"); exit(1); }
  $zip->close();
' "$CAP/archive.zip" "$PHOTO_NO_THUMB" "$PHOTO" "$PHOTO_NO_THUMB" "$BASE_MISSING"

# --- v3's own restore, into a second freshly migrated install ------------------------------------
export DATA_DIR="$DST"
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
set +e
"$PHP" "$ROOT/bin/restore.php" "$CAP/archive.zip" --yes >"$CAP/restore.out" 2>"$CAP/restore.err"
CODE=$?
set -e
if [ "$CODE" -ne 0 ]; then
  echo "v3's restore failed (exit $CODE):" >&2
  cat "$CAP/restore.err" >&2
  exit 1
fi
"$PHP" "$ROOT/v4/scripts/restore-media-fixture.php" inventory "$DST" "$CAP/inventory.json"

node "$ROOT/v4/scripts/gen-restore-media-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
