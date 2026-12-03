#!/bin/bash
# The CSV-import fixture (plan §5 Phase 5 S5b, D255): what v3 answers for the three CSV API routes —
# `POST /api/v1/imports`, `GET /api/v1/imports/{id}` and `GET /api/v1/imports/{id}/preview` — captured
# over HTTP from a migrated and seeded install.
#
#     v4/scripts/gen-imports-fixture.sh          # write test/fixtures/php-imports.json
#     v4/scripts/gen-imports-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: the preview is `row()`'s dry run, and the mapping refusals, the `Link` header, the
# sample's formula indexes and the 404-all-causes answer are all sentences rather than shapes. None of
# that is wrong if v3 wrote it.
#
# What the upload file proves, row by row (see `imports-fixture-state.php` for the catalogue):
#   row 1  a location *path* whose parent exists and whose last segment does not; an existing category
#   row 2  the same path again, so the dry run's stand-in id is found rather than created twice
#   row 3  a location and a category nothing has, and two tags that do not exist
#   row 4  an `id` that exists (item 1, quantity 3): a quantity change, so the row is `update`
#   row 5  a quantity that is not a number: the row is `error`, and the sentence is v3's
#   row 6  the same line as row 4 again: the dry run's saved item makes it `same`, not `update`
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `zip`, `curl` and `jq`. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-imports.json"
PORT=${PORT:-8106}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "imports" "v4/scripts/gen-imports-fixture.sh"
fi

for tool in "$PHP" curl jq; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("zip") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and zip extensions (the runtime v3 uses)" >&2; exit 1; }

# Every file the answers below are derived from.
SOURCES=(
  "modules/ImportExport/Controllers/Api/ImportsController.php"
  "modules/ImportExport/Imports.php"
  "modules/ImportExport/CsvCells.php"
  "modules/Core/Libraries/Text.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Catalog/Calendar.php"
  "modules/Auth/Controllers/Api/JobsController.php"
  "modules/Core/Http/ApiResponse.php"
  "modules/Core/Http/ApiSecurityPolicy.php"
  "modules/Core/Filters/ApiCsrfFilter.php"
  "modules/Core/Http/ApiCsrf.php"
  "app/Config/Routes.php"
)

CAP=$(mktemp -d /tmp/apotheke-imports-fixture.XXXXXX)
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

# No APOTHEKE_CLOCK: v3's `Clock::now()` returns the environment string verbatim, so pinning it would
# store `2026-01-02T10:00:00Z` in `created_at` — a v3 quirk v4 must not reproduce. The fixture
# normalises the one stamp instead (see `gen-imports-fixture.mjs`).
export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" catalogue >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" users >/dev/null

# The upload: `line()`'s bytes are not used here — this is the client's file, written by hand so the
# rows above are visible in the fixture as text.
{
  printf 'id,name,location,category,quantity,notes,tags,value,purchase_date,serial,barcode,min_qty,expires_on,lent_to,lent_due\n'
  printf ',Lamp,Garage › Shelf 2,Kitchen,3,working lamp,kitchen;gift,12.50,2025-12-01,SN1,4006381333931,2,2027-01-01,,\n'
  printf ',Chair,Garage > Shelf 2,Kitchen,1,,kitchen,,,SN2,,,,,\n'
  printf ',Tent,Shed,Garden,2,,camping;outdoor,99.90,,,,,,,\n'
  printf '1,Mug,Garage,Kitchen,9,,,,,,,,,,\n'
  printf ',Bottle,,,many,,,,,,,,,,\n'
  printf '1,Mug,Garage,Kitchen,9,,,,,,,,,,\n'
} >"$CAP/upload.csv"

# `upload_max_filesize`/`post_max_size` are raised so a 6 MB upload reaches v3: at PHP's defaults the
# file is refused before `Imports::upload()` sees it, and the 5 MB sentence would never be captured.
( cd "$ROOT" && exec "$PHP" -d upload_max_filesize=64M -d post_max_size=64M -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"

# `requests.tsv` is what the writer turns into the fixture: name, method, path, in capture order.
: >"$CAP/requests.tsv"
note() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$CAP/requests.tsv"; }

# A jar starts consented: the app asks for `apotheke_consent=v1` before anything else.
fresh_jar() { printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$1"; }

# `sign_in <jar> <user>`: read the token, then post the credentials, the way a client does.
sign_in() {
  local jar=$1 who=$2 token
  fresh_jar "$jar"
  curl -sS -o "$CAP/session.body" -b "$jar" -c "$jar" -H "Origin: $ORIGIN" "$ORIGIN/api/v1/session"
  token=$(jq -r '.csrf_token' "$CAP/session.body")
  curl -sS -o /dev/null -b "$jar" -c "$jar" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
    -H "X-CSRF-Token: $token" --data-raw '{"username":"'"$who"'","password":"'"$PASSWORD"'"}' \
    "$ORIGIN/api/v1/session"
}

# `get <name> <jar> <path>` and `post_file <name> <jar> <path> <file>`; both record the request.
get() {
  note "$1" GET "$3"
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN" "$ORIGIN$3"
}
post_file() {
  note "$1" POST "$3"
  local token
  token=$(curl -sS -b "$2" -c "$2" -H "Origin: $ORIGIN" "$ORIGIN/api/v1/session" | jq -r '.csrf_token')
  curl -sS -D "$CAP/$1.headers" -o "$CAP/$1.body" -b "$2" -c "$2" -H "Origin: $ORIGIN" \
    ${4:+-F "file=@$4"} -H "X-CSRF-Token: $token" -X POST "$ORIGIN$3"
}

ADMIN="$CAP/admin.jar"; ED="$CAP/ed.jar"; VERA="$CAP/vera.jar"; ANON="$CAP/anon.jar"
sign_in "$ADMIN" admin
sign_in "$ED" ed
sign_in "$VERA" vera
fresh_jar "$ANON"

# The three upload refusals first, so the successful create is id 1 (none of them inserts a row).
post_file create_nofile "$ADMIN" /api/v1/imports ""
printf 'not,a,csv\x00file\n1,2,3,4\n' >"$CAP/nul.csv"
post_file create_notcsv "$ADMIN" /api/v1/imports "$CAP/nul.csv"
head -c 6291456 /dev/zero | tr '\0' 'a' >"$CAP/big.csv"
post_file create_big "$ADMIN" /api/v1/imports "$CAP/big.csv"

post_file create "$ADMIN" /api/v1/imports "$CAP/upload.csv"

# The three further rows cannot be made through the API at all.
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" rows >/dev/null
"$PHP" "$ROOT/v4/scripts/imports-fixture-state.php" gone >/dev/null

get show "$ADMIN" /api/v1/imports/1
get show_done "$ADMIN" /api/v1/imports/2
get show_gone "$ADMIN" /api/v1/imports/3
get show_stranger "$ED" /api/v1/imports/4
get show_missing "$ADMIN" /api/v1/imports/99
get show_viewer "$VERA" /api/v1/imports/1
get show_signed_out "$ANON" /api/v1/imports/1

MAP='id,name,location,category,quantity,notes,tags,value,purchase_date,serial,barcode,min_qty,expires_on,lent_to,lent_due'
get preview "$ADMIN" /api/v1/imports/1/preview
get preview_map1 "$ADMIN" "/api/v1/imports/1/preview?map=$MAP&create=1&skip_errors=1&per_page=2"
get preview_page2 "$ADMIN" "/api/v1/imports/1/preview?map=$MAP&create=1&skip_errors=1&per_page=2&page=2"
get preview_nocreate "$ADMIN" "/api/v1/imports/1/preview?map=$MAP&create=0&per_page=50"
get preview_two "$ADMIN" "/api/v1/imports/1/preview?map=name,name,quantity"
get preview_noname "$ADMIN" "/api/v1/imports/1/preview?map=location,category,quantity"
get preview_done "$ADMIN" /api/v1/imports/2/preview
get preview_gone "$ADMIN" /api/v1/imports/3/preview
get preview_stranger "$ED" /api/v1/imports/4/preview
get preview_signed_out "$ANON" /api/v1/imports/1/preview

node "$ROOT/v4/scripts/gen-imports-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
