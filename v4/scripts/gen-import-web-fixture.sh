#!/bin/bash
# The CSV import's WEB half (plan §5 Phase 5 S5c-1, D496): what v3 answers for the nine web route
# rows — `GET|HEAD|POST /import`, `/import/{id}`, `/import/{id}/(preview|commit)` — captured over
# HTTP from a migrated and seeded v3 install, plus the tables the sequence leaves behind.
#
#     v4/scripts/gen-import-web-fixture.sh          # regenerate test/fixtures/php-import-web.json
#     v4/scripts/gen-import-web-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why the pages are captured rather than written from the source: `ImportView::home()` and `::map()`
# are 60 lines of inline HTML each, and the whitespace PHP's `?>` leaves behind (a `?>` swallows the
# newline after it, so a taken `<?php if … ?>` line's indent prints and an untaken one's does not) is
# not something a reader reconstructs. The golden test compares v4's render with these bytes.
#
# The clock IS pinned (`APOTHEKE_CLOCK=2026-06-15 09:00:00`, the space form, as `gen-theme-fixture.sh`
# does): `Clock::now()` returns the environment string verbatim, so `created_at`/`finished_at` are the
# stored form and the home page's `ActivityView::time()` prints a fixed "15 Jun 2026, 12:00". Unlike
# `gen-imports-fixture.sh` nothing here is normalised for the clock.
#
# What the upload file proves, row by row (`upload.csv`):
#   row 1  a location *path* whose parent exists and whose last segment does not; an existing category
#   row 2  the same path again, so the dry run's stand-in id is found rather than created twice
#   row 3  a location and a category nothing has, and two tags that do not exist
#   row 4  an `id` that exists (item 1, quantity 3): a quantity change, so the row is `update`
#   row 5  a quantity that is not a number: the row is `error`, and the sentence is v3's
#   row 6  the same line as row 4 again: the dry run's saved item makes it `same`, not `update`
# `clean.csv` is the error-free upload import 2 commits without a `skip_errors`.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`; `curl`; `jq` is NOT needed.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-import-web.json"
PORT=${PORT:-8118}
APP_PASSWORD="${APP_PASSWORD:-fixture-password}"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "import-web" \
    "v4/scripts/gen-import-web-fixture.sh"
fi

for tool in "$PHP" curl; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file the answers below are derived from.
SOURCES=(
  "modules/ImportExport/Controllers/ImportController.php"
  "modules/ImportExport/Views/ImportView.php"
  "modules/ImportExport/Imports.php"
  "modules/ImportExport/CsvCells.php"
  "modules/Activity/Views/ActivityView.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Core/Libraries/Text.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Calendar.php"
  "modules/Core/Database/Writes.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/RoutePermission.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/RoleRepository.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Http/SessionGate.php"
  "modules/Core/Http/CookieConsent.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Http/ErrorPage.php"
  "app/Config/Routes.php"
  "VERSION"
  "public/assets/app.css"
  "public/assets/app.js"
  "public/assets/theme.js"
  "public/assets/icon.svg"
  "public/assets/favicon.svg"
  "public/assets/favicon.ico"
  "public/assets/apple-touch-icon.png"
  "public/assets/icon-32.png"
)

CAP=$(mktemp -d /tmp/apotheke-import-web-fixture.XXXXXX)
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

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$APP_PASSWORD" CI_ENVIRONMENT=production
export APOTHEKE_CLOCK="2026-06-15 09:00:00"
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
# The catalogue and the three accounts the scope cases need: `ed` and `eli` are editors (they hold
# `import`), `vera` is a viewer (she does not). Reused, not copied: it is the same state the API
# fixture's preview is captured against, and a second copy would be a second thing to keep in step.
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" catalogue >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" users >/dev/null

( cd "$ROOT" && exec "$PHP" -d upload_max_filesize=64M -d post_max_size=64M -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
: >"$CAP/requests.tsv"

# A jar starts consented: the app asks for `apotheke_consent=v1` before anything else.
fresh_jar() { printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$1"; }

sign_in() { # jar user
  local jar=$1 user=$2
  fresh_jar "$jar"
  curl -sS -o "$CAP/login-$user.html" -b "$jar" -c "$jar" "$BASE/login"
  local tok
  tok=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$CAP/login-$user.html" | head -1)
  [ -n "$tok" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
  curl -sS -o /dev/null -D "$CAP/login-$user.headers" -b "$jar" -c "$jar" \
    -H "Origin: $BASE" -H "Referer: $BASE/login" \
    --data-urlencode "csrf=$tok" --data-urlencode "username=$user" \
    --data-urlencode "password=$APP_PASSWORD" "$BASE/login"
  grep -qi "^location: /" "$CAP/login-$user.headers" ||
    { echo "sign-in for $user did not redirect: see $CAP/login-$user.headers" >&2; exit 1; }
}

ADMIN="$CAP/admin.jar"; ED="$CAP/ed.jar"; ELI="$CAP/eli.jar"; VERA="$CAP/vera.jar"; ANON="$CAP/anon.jar"
sign_in "$ADMIN" admin
sign_in "$ED" ed
sign_in "$ELI" eli
sign_in "$VERA" vera
fresh_jar "$ANON"

# The token each jar's pages print.
page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$ADMIN" "$CAP/token-admin.html")
ED_CSRF=$(page_token "$ED" "$CAP/token-ed.html")
ELI_CSRF=$(page_token "$ELI" "$CAP/token-eli.html")
VERA_CSRF=$(page_token "$VERA" "$CAP/token-vera.html")
for pair in "admin:$ADMIN_CSRF" "ed:$ED_CSRF" "eli:$ELI_CSRF" "vera:$VERA_CSRF"; do
  [ -n "${pair#*:}" ] || { echo "no CSRF token for ${pair%%:*}" >&2; exit 1; }
  printf '%s' "${pair#*:}" >"$CAP/csrf-${pair%%:*}.txt"
done

# `answer <state> <method> <path> <form> <csrf> <jar>` — a page request. `csrf` is a user name
# (`admin`, `ed`, …) to append the token, or `-` for no token at all (the 419). `form` is
# `key=value&…` without the token, which is added here and stripped again for the fixture.
# `answer_file <state> <method> <path> <form> <csrf> <jar> <file|-> <file-name>` — a multipart one.
record() { # state method path form csrf jar file
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" >>"$CAP/requests.tsv"
}

send() { # state method path form csrf jar multipart file name
  local state=$1 method=$2 path=$3 form=$4 csrf=$5 jar=$6 multipart=$7 file=$8 name=$9
  local args=(-sS -D "$CAP/$state.headers" -o "$CAP/$state.body")
  if [ "$method" = "HEAD" ]; then args+=(-I); else args+=(-X "$method"); fi
  local tok=""
  if [ "$csrf" != "-" ]; then
    tok=$(cat "$CAP/csrf-$csrf.txt")
    if [ "$form" = "-" ]; then form="csrf=$tok"; else form="$form&csrf=$tok"; fi
  fi
  local pair
  if [ "$form" != "-" ]; then
    while IFS= read -r pair || [ -n "$pair" ]; do
      if [ -z "$pair" ]; then continue; fi
      if [ "$multipart" = "1" ]; then args+=(-F "$pair"); else args+=(--data-urlencode "$pair"); fi
    done < <(printf '%s' "$form" | tr '&' '\n')
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  if [ "$file" != "-" ]; then
    args+=(-F "csv=@$file;filename=$name;type=text/csv")
  fi
  [ -n "$jar" ] && args+=(-b "$jar" -c "$jar")
  curl "${args[@]}" "$BASE$path"
  # The fixture's request record: the form WITHOUT the token (the replay adds its own), the account
  # the token belongs to (`-` for none), the jar, and the uploaded file's name or `-`.
  local clean="$4"
  if [ "$method" = "HEAD" ]; then clean=-; fi
  record "$state" "$method" "$path" "$clean" "$csrf" "$jar" "$name"
}

answer() { send "$1" "$2" "$3" "$4" "$5" "$6" 0 - -; }
answer_file() { send "$1" "$2" "$3" "$4" "$5" "$6" 1 "$7" "${8:--}"; }

# --- the two upload files ------------------------------------------------------------------------
{
  printf 'id,name,location,category,quantity,notes,tags,value,purchase_date,serial,barcode,min_qty,expires_on,lent_to,lent_due\n'
  printf ',Lamp,Garage › Shelf 2,Kitchen,3,working lamp,kitchen;gift,12.50,2025-12-01,SN1,4006381333931,2,2027-01-01,,\n'
  printf ',Chair,Garage > Shelf 2,Kitchen,1,,kitchen,,,SN2,,,,,\n'
  printf ',Tent,Shed,Garden,2,,camping;outdoor,99.90,,,,,,,\n'
  printf '1,Mug,Garage,Kitchen,9,,,,,,,,,,\n'
  printf ',Bottle,,,many,,,,,,,,,,\n'
  printf '1,Mug,Garage,Kitchen,9,,,,,,,,,,\n'
} >"$CAP/upload.csv"
{
  printf 'name,quantity\n'
  printf 'Rope,2\n'
  printf 'Crate,1\n'
} >"$CAP/clean.csv"

MAP='col[0]=id&col[1]=name&col[2]=location&col[3]=category&col[4]=quantity&col[5]=notes&col[6]=tags&col[7]=value&col[8]=purchase_date&col[9]=serial&col[10]=barcode&col[11]=min_qty&col[12]=expires_on&col[13]=lent_to&col[14]=lent_due'

# --- the history: empty first, so the upload form and no list are one answer ---------------------
answer homeEmpty GET "/import" - admin "$ADMIN"

# --- the guest half (L-1500, L-1501): guest browsing on, the Guest role holding Import -----------
"$PHP" "$ROOT/v4/scripts/import-web-fixture-state.php" guest-on >/dev/null
answer guestHome GET "/import" - - "$ANON"
# The guest's own page minted a session to print a token: that token is what the 403 needs, because a
# POST without one is the 419 the `sessioncsrf` filter answers first.
sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$CAP/guestHome.body" | head -1 | tr -d '\n' >"$CAP/csrf-guest.txt"
[ -s "$CAP/csrf-guest.txt" ] || { echo "no CSRF token on the guest page" >&2; exit 1; }
answer_file guestUpload POST "/import" - guest "$ANON" "$CAP/upload.csv" "guest.csv"
# `answer_file` with no file: the form half is `-`, so nothing is sent but the token.
answer uploadNoFile POST "/import" - admin "$ADMIN"
"$PHP" "$ROOT/v4/scripts/import-web-fixture-state.php" guest-off >/dev/null

# --- the upload, and the page it lands on --------------------------------------------------------
answer_file upload POST "/import" - admin "$ADMIN" "$CAP/upload.csv" "upload.csv"
answer mapPage GET "/import/1" - admin "$ADMIN"
answer previewErrors POST "/import/1/preview" "$MAP&create=1" admin "$ADMIN"
answer previewSkip POST "/import/1/preview" "$MAP&create=1&skip_errors=1" admin "$ADMIN"
# The two mapping refusals: `name` twice, and no `name` at all.
answer previewTwo POST "/import/1/preview" "col[0]=name&col[1]=name&create=1" admin "$ADMIN"
answer previewNoName POST "/import/1/preview" "col[0]=location&col[1]=quantity&create=1" admin "$ADMIN"
# A commit with a row still in error and no `skip_errors`: v3's own 422 sentence, re-rendered.
answer commitNoSkip POST "/import/1/commit" "$MAP&create=1" admin "$ADMIN"
# GET on the two POST-only actions, and an id that is not there.
answer mapGetPreview GET "/import/1/preview" - admin "$ADMIN"
answer mapUnknown GET "/import/999999" - eli "$ELI"
# 419 before the token: the page's own CSRF check.
answer previewNoCsrf POST "/import/1/preview" "$MAP&create=1" - "$ADMIN"

# --- a second account's upload: the stranger's 404, and the history scoped to its own uploader ---
answer_file uploadEd POST "/import" - ed "$ED" "$CAP/clean.csv" "clean.csv"
answer mapStranger GET "/import/2" - eli "$ELI"
answer homeEd GET "/import" - ed "$ED"
# The viewer's 403: her role holds `view`, not `import`, and she IS signed in.
answer homeViewer GET "/import" - vera "$VERA"
answer mapViewer GET "/import/2" - vera "$VERA"

# --- the commit: first the refusal (already captured), then the real one with `skip_errors` -------
answer commit POST "/import/1/commit" "$MAP&create=1&skip_errors=1" admin "$ADMIN"
answer homeDone GET "/import?done=1" - admin "$ADMIN"
answer homeDoneOther GET "/import?done=1" - eli "$ELI"
answer mapAfterDone GET "/import/1" - admin "$ADMIN"
# HEAD shares the GET handler (`headasget`), so its body is empty and its headers are the GET's.
answer headMap HEAD "/import/2" - - "$ED"

# --- the error-free import, end to end ------------------------------------------------------------
answer previewClean POST "/import/2/preview" "col[0]=name&col[1]=quantity&create=1" ed "$ED"
answer commitClean POST "/import/2/commit" "col[0]=name&col[1]=quantity&create=1" ed "$ED"
answer homeFinal GET "/import" - admin "$ADMIN"
answer homeFinalEd GET "/import" - ed "$ED"

# --- what the sequence leaves behind, table for table (DoD 7) -------------------------------------
"$PHP" "$ROOT/v4/scripts/import-web-fixture-state.php" dump "$CAP/final.json" >/dev/null

printf '%s' "$BASE" >"$CAP/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" >"$CAP/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" >"$CAP/version.txt"

FIXTURE_NOTE='Raw answers of v3'"'"'s nine CSV-import web routes (`ImportController::index` and `::import`, `ImportView::home` and `::map`) and of the tables the sequence leaves, captured over HTTP from a migrated and seeded SQLite install at APOTHEKE_CLOCK=2026-06-15 09:00:00 with the assets mtimes pinned to 0. The sequence uploads a six-row file, previews it with and without skip_errors, posts the two mapping refusals, commits without skip (v3'"'"'s 422), then commits with it; uploads a clean file as ed, previews and commits it; and reads the home page before, between and after, as an admin, as the uploader and as a viewer. Normalised out of every body: the CSRF token (<csrf>) and the version the footer prints (<version>). final.json is the database after the last answer, table for table.'
SETTINGS="app_name,app_tagline,theme_default,accent,auth_enabled,auth_guest_disabled,auth_register_disabled,auth_register_role,auth_register_approval,session_days,session_idle_hours,trust_proxy,time_format,timezone,currency,import_create_missing"
FIXTURE_GENERATOR="v4/scripts/gen-import-web-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
  node "$ROOT/v4/scripts/gen-import-web-fixture.mjs" write "$CAP" "$OUT_JSON" "$ROOT" \
  "$(cat "$CAP/php.txt")" "$(cat "$CAP/version.txt")" "${SOURCES[@]}"
