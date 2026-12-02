#!/bin/bash
# The jobs fixture (plan §5 Phase 5 S6a, D241): what v3 answers for `GET /api/v1/jobs/{id}`, captured
# over HTTP from a migrated and seeded install.
#
#     v4/scripts/gen-jobs-fixture.sh          # regenerate test/fixtures/php-jobs.json
#     v4/scripts/gen-jobs-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the answer is `Job::view()`'s six fields in v3's order (`id, type, status, progress,
# result, error`), with `progress` null unless the checkpoint holds both `done` and `total` as ints —
# and four different causes (`no row`, `type not in Services::jobPermissions()`, the role lacks that
# permission, neither the starter nor an admin) all answer the same `404 not_found` "Job not found.",
# which is a rule about what must *not* differ between them. None of that is wrong if v3 answered it.
#
# The states come from rows, not from a worker: `php spark jobs:work` is the CLI this crate of tests
# exercises separately (`Ci4ApiJobsTest`'s own `work()`), and the five rows here are inserted the way
# `JobQueue::enqueue()` leaves them, through `api-fixture-state.php job`. Job ids are deterministic on
# a fresh install (the `jobs` table is empty after `apotheke:seed`), so nothing is normalised: the
# bodies are compared byte for byte, ids included.
#
# `restore.confirm`'s row is `queued` on purpose: recovery returns a queued row untouched, so its
# answer is the 202 body a client reads straight after a confirm. A `running` one would be reconciled
# against a manifest this capture does not have.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, `curl` and `jq`. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-jobs.json"
PORT=${PORT:-8104}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "jobs" "v4/scripts/gen-jobs-fixture.sh"
fi

for tool in "$PHP" curl jq; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file an answer below is derived from.
SOURCES=(
  "modules/Auth/Controllers/Api/JobsController.php"
  "modules/Core/Jobs/JobRecovery.php"
  "modules/Backup/Jobs/RestoreConfirmRecovery.php"
  "modules/Core/Jobs/Job.php"
  "modules/Core/Jobs/JobQueue.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/RoleRepository.php"
  "modules/Auth/UserRepository.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "modules/Core/Http/ApiResponse.php"
  "app/Config/Services.php"
  "app/Config/Filters.php"
  "app/Config/Routes.php"
  "docs/api/openapi.yaml"
)

CAP=$(mktemp -d /tmp/apotheke-jobs-fixture.XXXXXX)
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

state() { "$PHP" "$ROOT/v4/scripts/api-fixture-state.php" "$@"; }

ensure_consent() {
  if ! grep -q "apotheke_consent" "$JAR" 2>/dev/null; then
    printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >>"$JAR"
  fi
}

# One answer: <name> <state> <none|consent|session> <METHOD> <path>
#   [--body <text>] [--csrf] [--no-csrf]
step() {
  local name=$1 st=$2 uses=$3 method=$4 path=$5
  shift 5
  local body="" body_sent=false csrf=csrfsent
  while [ $# -gt 0 ]; do
    case "$1" in
      --body) body=$2; body_sent=true; shift 2 ;;
      --csrf) shift ;;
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

# --- the five rows, and the accounts that may or may not see them ------------------------------
state user ed editor active >/dev/null
state user eli editor active >/dev/null
state user vera viewer active >/dev/null

JOB_QUEUED=$(state job '{"type":"import.commit","status":"queued","actor":"ed","payload":{"import_id":1}}' | sed 's/id=//')
JOB_DONE=$(state job '{"type":"import.commit","status":"done","actor":"ed","payload":{"import_id":2},"checkpoint":{"done":3,"total":3},"result":{"created":2,"updated":0,"unchanged":0,"skipped":1,"made":{"location":["Shed","Garage"],"category":[],"tag":[]}},"attempts":1,"max_attempts":1,"finished_at":"2026-01-01 00:00:30"}' | sed 's/id=//')
JOB_FAILED=$(state job '{"type":"import.commit","status":"failed","actor":"admin","payload":{"import_id":3},"error":"The job stopped on an internal error. The server log has the details.","attempts":3,"max_attempts":3,"finished_at":"2026-01-01 00:00:30"}' | sed 's/id=//')
JOB_NOPERM=$(state job '{"type":"backup.restore","status":"failed","actor":"admin","payload":{},"error":"The job stopped on an internal error. The server log has the details.","attempts":3,"max_attempts":3,"finished_at":"2026-01-01 00:00:30"}' | sed 's/id=//')
JOB_VIEWER=$(state job '{"type":"import.commit","status":"failed","actor":"vera","payload":{"import_id":4},"error":"The job stopped on an internal error. The server log has the details.","attempts":3,"max_attempts":3,"finished_at":"2026-01-01 00:00:30"}' | sed 's/id=//')
JOB_RESTORE=$(state job '{"type":"restore.confirm","status":"queued","actor":"admin","payload":{"upload":"0123456789abcdef0123456789abcdef","owner":"user:1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","settings":false},"max_attempts":1}' | sed 's/id=//')

# --- A. before signing in: the permission filter's own answer ---------------------------------
step guest_job none consent "GET" "/api/v1/jobs/$JOB_QUEUED" --no-csrf

# --- sign in, as a client does: read the token, then post the credentials ---------------------
step session_admin none consent GET /api/v1/session
step sign_in none session POST /api/v1/session --csrf \
  --body '{"username":"admin","password":"'"$PASSWORD"'"}'

# --- B. an admin reads every job that has a permission, and only those ------------------------
step admin_queued none session GET "/api/v1/jobs/$JOB_QUEUED"
step admin_done done session GET "/api/v1/jobs/$JOB_DONE"
step admin_failed failed session GET "/api/v1/jobs/$JOB_FAILED"
step admin_noPermission failed session GET "/api/v1/jobs/$JOB_NOPERM"
step admin_restoreQueued queued session GET "/api/v1/jobs/$JOB_RESTORE"
step admin_unknown none session GET /api/v1/jobs/999999

# --- C. the starter and a stranger: the same 404 for the second ------------------------------
step sign_in_ed none session POST /api/v1/session --csrf \
  --body '{"username":"ed","password":"'"$PASSWORD"'"}'
step starter_own none session GET "/api/v1/jobs/$JOB_QUEUED"
step starter_other none session GET "/api/v1/jobs/$JOB_FAILED"
step sign_in_eli none session POST /api/v1/session --csrf \
  --body '{"username":"eli","password":"'"$PASSWORD"'"}'
step other_importUser none session GET "/api/v1/jobs/$JOB_QUEUED"
step sign_in_vera none session POST /api/v1/session --csrf \
  --body '{"username":"vera","password":"'"$PASSWORD"'"}'
step viewer_noPermission none session GET "/api/v1/jobs/$JOB_QUEUED"
step viewer_restore none session GET "/api/v1/jobs/$JOB_RESTORE"
# The starter who lacks the type's permission: being the job's own starter is not enough.
step viewer_own none session GET "/api/v1/jobs/$JOB_VIEWER"

jq -n --arg queued "$JOB_QUEUED" --arg done "$JOB_DONE" --arg failed "$JOB_FAILED" \
  --arg noperm "$JOB_NOPERM" --arg restore "$JOB_RESTORE" --arg viewer "$JOB_VIEWER" \
  '{queued: $queued, done: $done, failed: $failed, noperm: $noperm, restore: $restore, viewer: $viewer}' >"$CAP/ids.json"

node "$ROOT/v4/scripts/gen-jobs-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
