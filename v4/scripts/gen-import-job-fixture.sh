#!/bin/bash
# The CSV import's API commit and its job (plan §5 Phase 5 S5c-2, D508): what v3 answers for
# `POST /api/v1/imports/{id}/commit` and for the job it queues — captured over HTTP from a migrated
# and seeded v3 install, with the queued job then RUN by v3's own worker (`spark jobs:work --once`)
# and read again through `GET /api/v1/jobs/{id}`.
#
#     v4/scripts/gen-import-job-fixture.sh          # regenerate test/fixtures/php-import-job.json
#     v4/scripts/gen-import-job-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# The clock IS pinned (`APOTHEKE_CLOCK=2026-06-15 09:00:00`), so `Clock::now()` is that string and
# `imports.finished_at`/`jobs.created_at` carry it. Nothing is normalised for the clock; the writer
# normalises nothing at all.
#
# What the run proves, in order:
#   - the body is read only after the running-job check: every refusal below is answered for an
#     import with NO job yet, so each one reaches its own step (`:171-196`)
#   - a body that is not JSON is the 400; a mapping that names `name` twice is the 422 on `map`; a
#     file with an error row and no `skip_errors` is the 422 on `rows`, in v3's API sentence
#   - 419 without the token, 403 for a viewer's role, 401 signed out, 404 for a stranger's import
#     and for a missing id, 409 for a done one, 410 for an upload whose file was swept
#   - the 202 carries the job's six fields and `Location: /api/v1/jobs/1`
#   - a SECOND submit while the job is queued answers that same job, byte for byte (the pair)
#   - after `jobs:work --once`, the job read is `done`, its `result` is the commit's summary and its
#     `progress` is `done`/`total`; the import row is `done` and its file is gone
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`; `curl`; `jq`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-import-job.json"
PORT=${PORT:-8128}
PASSWORD="${APP_PASSWORD:-fixture-password}"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "import-job" \
    "v4/scripts/gen-import-job-fixture.sh"
fi

for tool in "$PHP" curl jq; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file the answers below are derived from.
SOURCES=(
  "modules/ImportExport/Controllers/Api/ImportsController.php"
  "modules/ImportExport/Jobs/ImportCommitJob.php"
  "modules/ImportExport/Imports.php"
  "modules/ImportExport/CsvCells.php"
  "modules/Core/Jobs/JobQueue.php"
  "modules/Core/Jobs/JobRunner.php"
  "modules/Core/Jobs/JobContext.php"
  "modules/Core/Jobs/Job.php"
  "modules/Core/Jobs/JobFailed.php"
  "modules/Core/Jobs/JobInterrupted.php"
  "modules/Core/Http/ApiResponse.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Database/Writes.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Calendar.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/RoutePermission.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/RoleRepository.php"
  "app/Config/Routes.php"
  "app/Config/Services.php"
  "VERSION"
)

CAP=$(mktemp -d /tmp/apotheke-import-job-fixture.XXXXXX)
DATA="$CAP/data"
SERVER_LOG="$CAP/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${KEEP_CAPTURE:-}" = "1" ]; then echo "capture kept: $CAP" >&2; else rm -rf "$CAP"; fi
}
trap cleanup EXIT

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" CI_ENVIRONMENT=production
export APOTHEKE_CLOCK="2026-06-15 09:00:00"
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" catalogue >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" users >/dev/null

# The upload: five columns, and one row whose quantity is not a number — the 422 on `rows`.
{
  printf 'name,location,category,quantity,tags\n'
  printf 'Lamp,Garage,Kitchen,3,kitchen\n'
  printf 'Rope,Shed,Garden,2,\n'
  printf 'Bottle,,,many,\n'
} >"$CAP/upload.csv"

( cd "$ROOT" && exec "$PHP" -d upload_max_filesize=64M -d post_max_size=64M -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
: >"$CAP/requests.tsv"
note() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$CAP/requests.tsv"; }

fresh_jar() { printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$1"; }

sign_in() {
  local jar=$1 who=$2 token
  fresh_jar "$jar"
  curl -sS -o "$CAP/session.body" -b "$jar" -c "$jar" -H "Origin: $ORIGIN" "$ORIGIN/api/v1/session"
  token=$(jq -r '.csrf_token' "$CAP/session.body")
  curl -sS -o /dev/null -b "$jar" -c "$jar" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
    -H "X-CSRF-Token: $token" --data-raw '{"username":"'"$who"'","password":"'"$PASSWORD"'"}' \
    "$ORIGIN/api/v1/session"
}

token_of() { curl -sS -b "$1" -c "$1" -H "Origin: $ORIGIN" "$ORIGIN/api/v1/session" | jq -r '.csrf_token'; }

get() { # name jar path
  note "$1" GET "$3"
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN" "$ORIGIN$3"
}

post_json() { # name jar path body|-
  note "$1" POST "$3"
  local token args=(-sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN"
    -H "Content-Type: application/json" -X POST)
  token=$(token_of "$2")
  [ -n "$token" ] && args+=(-H "X-CSRF-Token: $token")
  [ "${4:--}" != "-" ] && args+=(--data-raw "$4")
  curl "${args[@]}" "$ORIGIN$3"
}

post_json_notoken() { # name jar path body
  note "$1" POST "$3"
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN" \
    -H "Content-Type: application/json" -X POST --data-raw "$4" "$ORIGIN$3"
}

ADMIN="$CAP/admin.jar"; ED="$CAP/ed.jar"; VERA="$CAP/vera.jar"; ANON="$CAP/anon.jar"
sign_in "$ADMIN" admin
sign_in "$ED" ed
sign_in "$VERA" vera
fresh_jar "$ANON"

# The upload first, so it is import 1; then the three states no request can make (2 done, 3 swept,
# 4 another account's) — `imports-fixture-state.php`, the same rows the S5b fixture uses.
note upload POST /api/v1/imports
curl -sS -D "$CAP/upload.headers" -o "$CAP/upload.body" -b "$ADMIN" -c "$ADMIN" -H "Origin: $ORIGIN" \
  -F "file=@$CAP/upload.csv;type=text/csv" -H "X-CSRF-Token: $(token_of "$ADMIN")" \
  -X POST "$ORIGIN/api/v1/imports" >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" rows >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" gone >/dev/null

MAP='"name","location","category","quantity","tags"'
# The refusals, all against import 1, which has no job yet — so each reaches its own step.
post_json commitBadJson "$ADMIN" /api/v1/imports/1/commit '{"map":'
post_json commitBadMap "$ADMIN" /api/v1/imports/1/commit \
  "{\"map\":[\"name\",\"name\",\"category\",\"quantity\",\"tags\"],\"create\":true}"
post_json commitNoSkip "$ADMIN" /api/v1/imports/1/commit \
  "{\"map\":[$MAP],\"create\":true}"
post_json_notoken commitNoToken "$ADMIN" /api/v1/imports/1/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitViewer "$VERA" /api/v1/imports/1/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitSignedOut "$ANON" /api/v1/imports/1/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitStranger "$ED" /api/v1/imports/4/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitMissing "$ADMIN" /api/v1/imports/999/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitDone "$ADMIN" /api/v1/imports/2/commit "{\"map\":[$MAP],\"create\":true}"
post_json commitGone "$ADMIN" /api/v1/imports/3/commit "{\"map\":[$MAP],\"create\":true}"

# The commit itself, with `skip_errors`, then a second submit while it is queued (the pair).
post_json commit "$ADMIN" /api/v1/imports/1/commit "{\"map\":[$MAP],\"create\":true,\"skip_errors\":true}"
post_json commitAgain "$ADMIN" /api/v1/imports/1/commit "{\"map\":[$MAP],\"create\":true,\"skip_errors\":true}"

# The job as the request path shows it: queued, then — after v3's own worker runs — done, with the
# commit's summary as its result and done/total as its progress.
get jobQueued "$ADMIN" /api/v1/jobs/1
get importBefore "$ADMIN" /api/v1/imports/1

( cd "$ROOT" && "$PHP" spark jobs:work --once ) >"$CAP/worker.log" 2>&1 ||
  { echo "jobs:work failed: see $CAP/worker.log" >&2; cat "$CAP/worker.log" >&2; exit 1; }

get jobDone "$ADMIN" /api/v1/jobs/1
get importDone "$ADMIN" /api/v1/imports/1
get home "$ADMIN" /

# What the sequence leaves behind, table for table (DoD 7): the job's row included.
"$PHP" "$ROOT/v4/scripts/import-job-fixture-state.php" dump "$CAP/final.json" >/dev/null

printf '%s' "$ORIGIN" >"$CAP/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" >"$CAP/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" >"$CAP/version.txt"

SETTINGS="app_name,app_tagline,theme_default,accent,auth_enabled,auth_guest_disabled,auth_register_disabled,auth_register_role,auth_register_approval,session_days,session_idle_hours,trust_proxy,time_format,timezone,currency,import_create_missing"
FIXTURE_GENERATOR="v4/scripts/gen-import-job-fixture.sh" \
  node "$ROOT/v4/scripts/gen-import-job-fixture.mjs" write "$CAP" "$OUT_JSON" "$ROOT" \
  "$(cat "$CAP/php.txt")" "$(cat "$CAP/version.txt")" "${SOURCES[@]}"
