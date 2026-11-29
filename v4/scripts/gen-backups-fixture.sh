#!/bin/bash
# The stored-backups fixture (plan §5 Phase 5 S1, D210): what v3 answers for `GET /api/v1/backups`
# and `GET /api/v1/backups/{id}`, captured over HTTP from a migrated and seeded SQLite install whose
# backups were made by v3's own `StoredBackups::store()`.
#
#     v4/scripts/gen-backups-fixture.sh          # regenerate test/fixtures/php-backups.json
#     v4/scripts/gen-backups-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a capture and not a table read off the code: the answer is a manifest v3 wrote, in the key order
# v3 writes, over a zip v3 produced, with a `Content-Length` from the manifest and a filename built
# from the id. Reading it wrong is easy and none of it is wrong if v3 answered it.
#
# The stored bytes are the fixture's own. `store()` writes a zip stamped with a temp file's mtime, so two
# runs a few seconds apart differ in size and sha256 (measured: 1549, 1549, 1550 on this box) — none of
# which is v3's answer. So the first capture keeps the backups it made inside `php-backups.json`, and
# every later capture lays those same bytes back down (`lay`) and re-asks the questions. Two captures
# therefore produce the same file, and nothing in it is a placeholder: the ids, the sizes, the sha256s
# and `created_at` (pinned by `APOTHEKE_CLOCK`) are all v3's.
#
# One consequence worth knowing: re-running this script does **not** re-run `store()`. To re-pin the
# stored bytes, delete `v4/test/fixtures/php-backups.json` first — that is the only way, deliberately,
# because a fixture whose numbers move between runs is not one.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`, `curl` and `jq`. Point `PHP` at the binary when
# `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-backups.json"
PORT=${PORT:-8097}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "stored-backups" "v4/scripts/gen-backups-fixture.sh"
fi

for tool in "$PHP" curl jq node; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file an answer below is derived from.
SOURCES=(
  "modules/Backup/StoredBackups.php"
  "modules/Backup/Backups.php"
  "modules/Backup/Controllers/Api/BackupsController.php"
  "modules/Backup/Restorer.php"
  "modules/Catalog/Items/Attachments.php"
  "modules/Media/ImageStore.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Settings/SettingsService.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "modules/Core/Http/ApiResponse.php"
  "modules/Core/Http/ApiSecurityPolicy.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Http/SameOrigin.php"
  "modules/Core/Filters/ApiCsrfFilter.php"
  "modules/Core/Filters/ConsentFilter.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/RoleRepository.php"
  "app/Config/Filters.php"
  "app/Config/Routes.php"
)

CAP=$(mktemp -d /tmp/apotheke-backups-fixture.XXXXXX)
# The previous fixture is this capture's input state; it is read before anything is written.
PREVIOUS="-"
if [ -f "$OUT" ]; then
  cp "$OUT" "$CAP/previous.json"
  PREVIOUS="$CAP/previous.json"
fi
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

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=Europe/Athens CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
STEPS="$CAP/steps.jsonl"
: >"$STEPS"
TOKEN=""

state() { "$PHP" "$ROOT/v4/scripts/backups-fixture-store.php" "$@"; }

ensure_consent() {
  if ! grep -q "apotheke_consent" "$JAR" 2>/dev/null; then
    printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >>"$JAR"
  fi
}

# One answer: <name> <state> <none|consent|session> <METHOD> <path> [--body <text>] [--csrf]
step() {
  local name=$1 st=$2 uses=$3 method=$4 path=$5
  shift 5
  local body="" body_sent=false csrf=none
  while [ $# -gt 0 ]; do
    case "$1" in
      --body) body=$2; body_sent=true; shift 2 ;;
      --csrf) csrf=csrfsent; shift ;;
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
  if [ "$csrf" = csrfsent ]; then
    [ -n "$TOKEN" ] || { echo "step $name: no CSRF token" >&2; exit 2; }
    args+=(-H "X-CSRF-Token: $TOKEN")
  fi
  args+=(-H "Origin: $ORIGIN")

  # A body that stops short is an answer here, not a failure: v3 streams a backup download, so a
  # missing part kills the response mid-body. curl's exit code is recorded so the fixture can say so.
  local code=0
  curl "${args[@]}" "$ORIGIN$path" || code=$?
  ensure_consent

  jq -cn --arg name "$name" --arg st "$st" --arg method "$method" --arg path "$path" --argjson code "$code" \
    '{name: $name, state: $st, method: $method, path: $path, curlExit: $code}' >>"$STEPS"

  local fresh
  fresh=$(jq -r 'try (.csrf_token // "") catch ""' "$CAP/$name.body" 2>/dev/null || echo "")
  if [ -n "$fresh" ]; then TOKEN=$fresh; fi
}

# --- sign in, as a client does: read the token, then post the credentials ---------------------
step session_admin empty consent GET /api/v1/session
step sign_in empty session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}'

# --- A. nothing stored yet ------------------------------------------------------------------
step list_empty empty session GET /api/v1/backups
step download_missing empty session GET /api/v1/backups/20200101-000000-000000
step list_guest empty none GET /api/v1/backups

# --- B. two backups, one part and four, made by v3's own store() -----------------------------
# A small catalogue first (S2): the zip's entries are derived from what the rows name, so a backup of
# an empty catalogue would pin the order of one entry and nothing else.
if [ "$PREVIOUS" = "-" ]; then
  state catalog >/dev/null
fi
if [ "$PREVIOUS" = "-" ]; then
  A_ID=$(APOTHEKE_CLOCK="2026-11-12 09:30:00" state store pre-restore ada 0 | jq -r .id)
  B_ID=$(APOTHEKE_CLOCK="2026-11-12 09:30:01" state store export "job:job-1" 400 | jq -r .id)
else
  node "$ROOT/v4/scripts/gen-backups-fixture.mjs" lay "$PREVIOUS" "$DATA_DIR"
  A_ID=$(jq -r '.states.stored.backups[0].id' "$PREVIOUS")
  B_ID=$(jq -r '.states.stored.backups[1].id' "$PREVIOUS")
fi
# What v3's own ZipArchive reads back out of the first backup: the entry list, and backup.json's
# structure. Described once, then kept with the frozen bytes — the zip is not reproducible, so neither
# is the description, and re-deriving it from the same bytes is what `lay` gives every later capture.
if [ "$PREVIOUS" = "-" ]; then
  state describe "$A_ID" >"$CAP/written.json"
fi

# Two folders v3 must not list: one with a manifest whose part list does not describe its parts, and
# one with a part but no manifest at all (a store() that stopped before it wrote one).
C_ID="20200101-000000-aaaaaa"
D_ID="20200101-000001-bbbbbb"
mkdir -p "$DATA_DIR/backups/$C_ID" "$DATA_DIR/backups/$D_ID"
cp "$DATA_DIR/backups/$A_ID/manifest.json" "$DATA_DIR/backups/$C_ID/manifest.json"
sed -i "s/$A_ID/$C_ID/" "$DATA_DIR/backups/$C_ID/manifest.json"
state bad-manifest "$C_ID" >/dev/null
printf 'orphan' >"$DATA_DIR/backups/$D_ID/part-00001"

step list_stored stored session GET /api/v1/backups
step download_a stored session GET "/api/v1/backups/$A_ID"
step download_b stored session GET "/api/v1/backups/$B_ID"

# --- C. a role that may restore but not download ---------------------------------------------
state role desk '["view","restore-only"]'
state user desk desk
step sign_in_desk stored session POST /api/v1/session --csrf \
  --body '{"username":"desk","password":"'"$PASSWORD"'"}'
step list_desk stored session GET /api/v1/backups
step download_desk stored session GET "/api/v1/backups/$A_ID"

# --- D. the part that went missing: v3's 410, from inside a streamed body ---------------------
# Back to the admin first: the desk session above is the one the jar holds, and this answer is about
# the missing part, not about the permission.
step sign_in_admin_again stored session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}'
state part "$B_ID" 3 >/dev/null
step download_incomplete stored session GET "/api/v1/backups/$B_ID"

# The ids the capture used, so the writer can name each backup without guessing.
jq -n --arg a "$A_ID" --arg b "$B_ID" --arg c "$C_ID" --arg d "$D_ID" --arg data "$DATA" \
  '{a: $a, b: $b, c: $c, d: $d, data: $data}' >"$CAP/ids.json"

node "$ROOT/v4/scripts/gen-backups-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "$PREVIOUS" "${SOURCES[@]}"
