#!/bin/bash
# The restore-finish fixture (plan §5 Phase 5 S3b, D223): what v3 answers for
# `POST /api/v1/restores/{id}/finish` — the dry run — captured over HTTP from a migrated, seeded and
# catalogued install, plus the refusals `Restorer::open()` gives for archives v3 itself never writes.
#
#     v4/scripts/gen-restore-finish-fixture.sh          # regenerate test/fixtures/php-restore-finish.json
#     v4/scripts/gen-restore-finish-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: `finish` answers v3's own dry-run object — `created_at`, `driver`, the row count per
# table, how many photos are in the archive, and one warning per photo or attachment the backup.json
# names and the zip does not carry — wrapped in the upload view. It also *deletes the upload* on a
# sha256 mismatch or a refusal, which is a side effect no amount of reading pins.
#
# The zips: `Backups::create()` writes `good.zip` (v3's writer, over the catalogue
# `backups-fixture-store.php catalog` seeds — the same one S2's fixture uses), `warn.zip` is that zip
# with one photo and one attachment deleted by v3's own `ZipArchive`, and `craft` writes the archives
# that reach `checkEntries()`'s other refusals. All of them travel to v4 as base64 in the fixture, so
# the reader is tested against v3's writer rather than only against v4's own.
#
# `APOTHEKE_CLOCK` pins `backup.json`'s `created_at`, which is what the 200 body carries back. The
# id and that timestamp are normalised to `<id>`/`<datetime>` and nothing else.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, `curl` and `jq`. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-restore-finish.json"
PORT=${PORT:-8103}
PASSWORD="fixture-password"
STAMP="2026-11-12 09:30:00"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "restore-finish" "v4/scripts/gen-restore-finish-fixture.sh"
fi

for tool in "$PHP" curl jq node base64; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

SOURCES=(
  "modules/Backup/Restorer.php"
  "modules/Backup/RestoreObjectStore.php"
  "modules/Backup/RestoreUploads.php"
  "modules/Backup/Backups.php"
  "modules/Backup/JsonReader.php"
  "modules/Backup/Controllers/Api/RestoresController.php"
  "modules/Core/Exceptions/UserError.php"
  "modules/Core/Http/ApiResponse.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Core/Filters/ApiCsrfFilter.php"
  "modules/Core/Filters/ConsentFilter.php"
  "modules/Core/Http/SameOrigin.php"
  "modules/Core/Http/ApiSecurityPolicy.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "app/Config/Services.php"
  "app/Config/Filters.php"
  "app/Config/Routes.php"
)

CAP=$(mktemp -d /tmp/apotheke-restore-finish-fixture.XXXXXX)
DATA="$CAP/data"
JAR="$CAP/jar"
SOURCES_LOG="$CAP/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${KEEP_CAPTURE:-}" = "1" ]; then echo "capture kept: $CAP" >&2; else rm -rf "$CAP"; fi
}
trap cleanup EXIT

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=Europe/Athens CI_ENVIRONMENT=production
export APOTHEKE_CLOCK="$STAMP"
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
# The catalogue S2's fixture pins: two photos (one with a thumbnail), a kept original, an attachment.
( cd "$ROOT" && "$PHP" v4/scripts/backups-fixture-store.php catalog >/dev/null )

# --- the zips ------------------------------------------------------------------------------------
"$PHP" "$ROOT/v4/scripts/restore-finish-fixture.php" create "$CAP/good.zip" >/dev/null
# The entries are v3's; the timestamps are pinned, because `addFile()` stamps the file's mtime and a
# capture that cannot repeat itself is not an oracle (S2 found the same thing on the stored backups).
"$PHP" "$ROOT/v4/scripts/restore-finish-fixture.php" pin "$CAP/good.zip" >/dev/null
"$PHP" "$ROOT/v4/scripts/restore-finish-fixture.php" warn "$CAP/good.zip" "$CAP/warn.zip" >/dev/null
"$PHP" -r '$z=new ZipArchive(); $z->open($argv[1]); file_put_contents($argv[2], $z->getFromName("backup.json"));' \
  "$CAP/good.zip" "$CAP/backup.json"
"$PHP" "$ROOT/v4/scripts/restore-finish-fixture.php" craft "$CAP" >/dev/null
# Every crafted archive, answered by v3's own `Restorer::open()`: these are v3's sentences.
: >"$CAP/direct.jsonl"
for name in badname dupe huge big; do
  "$PHP" "$ROOT/v4/scripts/restore-finish-fixture.php" open "$CAP/$name.zip" |
    jq -c --arg name "$name" '{name: $name} + .' >>"$CAP/direct.jsonl"
done

GOOD_SIZE=$(wc -c <"$CAP/good.zip")
"$PHP" -r 'echo hash("sha256", (string) file_get_contents($argv[1])), "\n";' "$CAP/good.zip" >"$CAP/good.sha256"
WRONG_SHA=$(printf '0%.0s' $(seq 1 64))

# --- the server ----------------------------------------------------------------------------------
( cd "$ROOT" && exec "$PHP" -d upload_max_filesize=8M -d post_max_size=20M -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SOURCES_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
STEPS="$CAP/steps.jsonl"
: >"$STEPS"
TOKEN=""

state() { "$PHP" "$ROOT/v4/scripts/api-fixture-state.php" "$@"; }

ensure_consent() {
  if ! grep -q "apotheke_consent" "$JAR" 2>/dev/null; then
    printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >>"$JAR"
  fi
}

# One answer: <name> <state> <none|consent|session> <METHOD> <path> [--body <text>] [--csrf]
# [--file <path>] [--no-csrf]
step() {
  local name=$1 st=$2 uses=$3 method=$4 path=$5
  shift 5
  local body="" body_sent=false csrf=csrfsent form_file="" drop=false
  while [ $# -gt 0 ]; do
    case "$1" in
      --body) body=$2; body_sent=true; shift 2 ;;
      --csrf) shift ;;
      --file) form_file=$2; shift 2 ;;
      --no-csrf) csrf=none; shift ;;
      --drop) drop=true; shift ;;
      *) echo "step: bad argument $1" >&2; exit 2 ;;
    esac
  done

  local args=(-sS -D "$CAP/$name.headers" -o "$CAP/$name.body" -X "$method")
  case "$uses" in
    none) ;;
    consent) ensure_consent; args+=(-b "apotheke_consent=v1" -c "$JAR") ;;
    session) ensure_consent; args+=(-b "$JAR" -c "$JAR") ;;
    *) echo "step: bad uses $uses" >&2; exit 2 ;;
  esac
  if [ "$body_sent" = true ]; then args+=(--data-raw "$body" -H "Content-Type: application/json"); fi
  if [ -n "$form_file" ]; then args+=(-F "chunk=@$form_file"); fi
  if [ "$csrf" = csrfsent ] && [ "$method" != "GET" ]; then
    [ -n "$TOKEN" ] || { echo "step $name: no CSRF token" >&2; exit 2; }
    args+=(-H "X-CSRF-Token: $TOKEN")
  fi
  args+=(-H "Origin: $ORIGIN")

  curl "${args[@]}" "$ORIGIN$path"
  ensure_consent

  if [ "$drop" = false ]; then
    jq -cn --arg name "$name" --arg st "$st" --arg method "$method" --arg path "$path" \
      '{name: $name, state: $st, method: $method, path: $path}' >>"$STEPS"
  fi

  local fresh
  fresh=$(jq -r 'try (.csrf_token // "") catch ""' "$CAP/$name.body" 2>/dev/null || echo "")
  if [ -n "$fresh" ]; then TOKEN=$fresh; fi
}

# One upload of one whole file (it is smaller than the 8 MiB chunk), and the id it made.
upload() {
  local name=$1 file=$2 sha=${3:-}
  local size
  size=$(wc -c <"$file")
  if [ -n "$sha" ]; then
    step "${name}_create" none session POST /api/v1/restores --body "{\"size\":$size,\"sha256\":\"$sha\"}"
  else
    step "${name}_create" none session POST /api/v1/restores --body "{\"size\":$size}"
  fi
  local id
  id=$(jq -r '.id' "$CAP/${name}_create.body")
  step "${name}_chunk" none session POST "/api/v1/restores/$id/chunks/0" --file "$file"
  echo "$id"
}

# --- A0. before signing in: the permission filter's own answer -----------------------------------
# (First on purpose: a `consent` step rewrites the jar, which after the sign-in would lose the
# session cookie — the jar is curl's whole cookie store.)
step finish_guest none consent POST /api/v1/restores/00000000000000000000000000000000/finish --no-csrf

# --- sign in ------------------------------------------------------------------------------------
step session_admin none consent GET /api/v1/session
step sign_in none session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}'

# --- B. the dry run: a good backup, and the same backup with a photo and a file taken out --------
GOOD_ID=$(upload good "$CAP/good.zip")
step finish_ok ready session POST "/api/v1/restores/$GOOD_ID/finish"
WARN_ID=$(upload warn "$CAP/warn.zip")
step finish_warn ready session POST "/api/v1/restores/$WARN_ID/finish"
step delete_warn ready session DELETE "/api/v1/restores/$WARN_ID"

# --- C. an entry the backup never writes: the 422 envelope, on the field "backup" ----------------
BAD_ID=$(upload badname "$CAP/badname.zip")
step finish_badname ready session POST "/api/v1/restores/$BAD_ID/finish"
step show_badname gone session GET "/api/v1/restores/$BAD_ID"

# --- D. the sha256 does not match: 422, and the upload is gone afterwards ------------------------
MISMATCH_ID=$(upload mismatch "$CAP/good.zip" "$WRONG_SHA")
step finish_mismatch ready session POST "/api/v1/restores/$MISMATCH_ID/finish"
step show_mismatch gone session GET "/api/v1/restores/$MISMATCH_ID"

# --- E. an upload that never finished: the size is larger than what was sent ---------------------
step short_create none session POST /api/v1/restores --body '{"size":10}'
SHORT_ID=$(jq -r '.id' "$CAP/short_create.body")
printf 'abcd' >"$CAP/short.bin"
step short_chunk upload session POST "/api/v1/restores/$SHORT_ID/chunks/0" --file "$CAP/short.bin"
step finish_incomplete upload session POST "/api/v1/restores/$SHORT_ID/finish"
step delete_short upload session DELETE "/api/v1/restores/$SHORT_ID"

# --- F. an upload that was confirmed already: 409 (the restore itself is S3c's, not captured) ----
DONE_ID=$(upload done "$CAP/good.zip")
step finish_done ready session POST "/api/v1/restores/$DONE_ID/finish"
step confirm_done none session POST "/api/v1/restores/$DONE_ID/confirm" --body '{"confirm":true}' --drop
# A restore may end the sessions it ran inside; read a token and sign in again either way, so the
# answer below is the upload's and not a session's.
step session_admin2 none session GET /api/v1/session --drop
step sign_in_after none session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}' --drop
step finish_after_confirm restored session POST "/api/v1/restores/$DONE_ID/finish"

# --- G. a role that may not restore -------------------------------------------------------------
state user viewer viewer active >/dev/null
step sign_in_viewer none session POST /api/v1/session --csrf \
  --body '{"username":"viewer","password":"'"$PASSWORD"'"}' --drop
step finish_viewer none session POST "/api/v1/restores/$DONE_ID/finish"

jq -n --arg good "$GOOD_ID" --arg warn "$WARN_ID" --arg bad "$BAD_ID" --arg mismatch "$MISMATCH_ID" \
  --arg short "$SHORT_ID" --arg done "$DONE_ID" --arg size "$GOOD_SIZE" \
  --arg clock "$STAMP" --arg sha "$(cat "$CAP/good.sha256")" \
  '{good: $good, warn: $warn, bad: $bad, mismatch: $mismatch, short: $short, done: $done,
    size: $size, clock: $clock, sha256: $sha}' >"$CAP/ids.json"

node "$ROOT/v4/scripts/gen-restore-finish-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
