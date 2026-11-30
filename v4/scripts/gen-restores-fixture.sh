#!/bin/bash
# The restore-upload fixture (plan §5 Phase 5 S3a, D218): what v3 answers for the four restore-upload
# routes this slice ports — `POST /api/v1/restores`, `GET/DELETE /api/v1/restores/{id}` and
# `POST /api/v1/restores/{id}/chunks/{n}` — captured over HTTP from a migrated and seeded install.
#
#     v4/scripts/gen-restores-fixture.sh          # regenerate test/fixtures/php-restores.json
#     v4/scripts/gen-restores-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a capture: the answers are a key order (`id, status, size, chunk_size, received, next_chunk,
# idle_seconds`), a `Location` header on a 201, a 204 with no `Content-Type` at all, and the refusal
# map (`403 permission.denied`, `404 not_found`, `409 restore.conflict`, `413 upload.too_large`,
# `422 validation.failed` with `errors.upload`, `503 restore.busy` with `Retry-After: 60`). Every one
# of those is cheap to get subtly wrong by reading and none of it is wrong if v3 answered it.
#
# **The chunk size is pinned by the server's ini, not by the fixture.** v3 cuts `uploads.restore_chunk_kb`
# (8192 KiB by default) down to what one request takes, so a plain `php -S` would answer 2 MiB from its
# own defaults and the fixture would pin this box's php.ini. The server is started with
# `upload_max_filesize=8M` and `post_max_size=20M`, which makes `effectiveChunk()` answer 8 MiB —
# the same number v4 derives from `MAX_UPLOAD_MB=20` (`effectiveChunk(8192 KiB, 20 MiB)`), which is the
# substituted bound the spec names.
#
# Nothing is normalised except what the app cannot repeat: the upload's 32-hex id (random by design)
# becomes `<id>`, wherever it appears — the body, the `Location` header and the path.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`, `curl` and `jq`. Point `PHP` at the binary when
# `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-restores.json"
PORT=${PORT:-8099}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "restore-uploads" "v4/scripts/gen-restores-fixture.sh"
fi

for tool in "$PHP" curl jq node; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file an answer below is derived from.
SOURCES=(
  "modules/Backup/RestoreUploads.php"
  "modules/Backup/Controllers/Api/RestoresController.php"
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
  "modules/Auth/UserRepository.php"
  "app/Config/Services.php"
  "app/Config/Filters.php"
  "app/Config/Routes.php"
  "docs/api/openapi.yaml"
)

CAP=$(mktemp -d /tmp/apotheke-restores-fixture.XXXXXX)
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

# The chunk size is the server's, and it is pinned here so the fixture does not record this box's php.ini.
( cd "$ROOT" && exec "$PHP" -d upload_max_filesize=8M -d post_max_size=20M -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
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

# One byte of the body the chunks carry, written once.
CHUNK="$CAP/chunk.bin"
printf 'abcd' >"$CHUNK"
SHORT="$CAP/short.bin"
printf 'abcdefgh' >"$SHORT"

# One answer: <name> <state> <none|consent|session> <METHOD> <path>
#   [--body <text>] [--csrf] [--form <field>] [--file <path>] [--no-csrf]
# A JSON body is sent as `application/json`; `--form` sends `-F "<field>=@<file>"`.
step() {
  local name=$1 st=$2 uses=$3 method=$4 path=$5
  shift 5
  local body="" body_sent=false csrf=csrfsent form="" form_file=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --body) body=$2; body_sent=true; shift 2 ;;
      --csrf) shift ;;
      --form) form=$2; shift 2 ;;
      --file) form_file=$2; shift 2 ;;
      --no-csrf) csrf=none; shift ;;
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
  if [ -n "$form" ]; then args+=(-F "$form=@$form_file"); fi
  if [ "$csrf" = csrfsent ] && [ "$method" != "GET" ]; then
    [ -n "$TOKEN" ] || { echo "step $name: no CSRF token" >&2; exit 2; }
    args+=(-H "X-CSRF-Token: $TOKEN")
  fi
  args+=(-H "Origin: $ORIGIN")

  curl "${args[@]}" "$ORIGIN$path"
  ensure_consent

  jq -cn --arg name "$name" --arg st "$st" --arg method "$method" --arg path "$path" \
    '{name: $name, state: $st, method: $method, path: $path}' >>"$STEPS"

  local fresh
  fresh=$(jq -r 'try (.csrf_token // "") catch ""' "$CAP/$name.body" 2>/dev/null || echo "")
  if [ -n "$fresh" ]; then TOKEN=$fresh; fi
}

# --- A0. before signing in: the permission filter's own answer ---------------------------------
# (It runs first on purpose: a `consent` step rewrites the jar, and after the sign-in that would lose
# the session cookie — the jar is curl's whole cookie store, not a merge.)
step create_guest none consent POST /api/v1/restores --body '{"size":4}' --no-csrf

# --- sign in, as a client does: read the token, then post the credentials ---------------------
step session_admin none consent GET /api/v1/session
step sign_in none session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}'

# --- A. nothing uploaded: the body's refusals and the two 404s --------------------------------
step create_notJson none session POST /api/v1/restores --body '{"size":'
step create_noSize none session POST /api/v1/restores --body '{}'
step create_badSha none session POST /api/v1/restores --body '{"size":4,"sha256":"ABC"}'
step create_tooBig none session POST /api/v1/restores --body '{"size":545259521}'
step create_noCsrf none session POST /api/v1/restores --body '{"size":4}' --no-csrf
step show_missing none session GET /api/v1/restores/00000000000000000000000000000000
step show_notAnId none session GET /api/v1/restores/not-an-id

# --- B. one upload of four bytes, one chunk of four: the happy path and its neighbours --------
step create_ok none session POST /api/v1/restores --body '{"size":4}'
ID=$(jq -r '.id' "$CAP/create_ok.body")
step show_ok created session GET "/api/v1/restores/$ID"
step chunk_noField created session POST "/api/v1/restores/$ID/chunks/0" --form other --file "$CHUNK"
step chunk_outOfOrder created session POST "/api/v1/restores/$ID/chunks/1" --form chunk --file "$CHUNK"
step chunk_ok created session POST "/api/v1/restores/$ID/chunks/0" --form chunk --file "$CHUNK"
step chunk_pastSize created session POST "/api/v1/restores/$ID/chunks/1" --form chunk --file "$CHUNK"
step delete_ok created session DELETE "/api/v1/restores/$ID"
step show_after_delete gone session GET "/api/v1/restores/$ID"

# --- C. a second upload, ten bytes, one chunk of eight: the "short, not the last" refusal ------
step create_short none session POST /api/v1/restores --body '{"size":10}'
SHORT_ID=$(jq -r '.id' "$CAP/create_short.body")
step chunk_short short session POST "/api/v1/restores/$SHORT_ID/chunks/0" --form chunk --file "$SHORT"
step delete_short short session DELETE "/api/v1/restores/$SHORT_ID"

# --- D. a role that may do neither: the permission's own sentence ------------------------------
state user viewer viewer active
step sign_in_viewer none session POST /api/v1/session --csrf \
  --body '{"username":"viewer","password":"'"$PASSWORD"'"}'
step create_viewer none session POST /api/v1/restores --body '{"size":4}'

jq -n --arg ok "$ID" --arg short "$SHORT_ID" --arg data "$DATA" \
  '{ok: $ok, short: $short, data: $data}' >"$CAP/ids.json"

node "$ROOT/v4/scripts/gen-restores-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
