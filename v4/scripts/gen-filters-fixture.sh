#!/bin/bash
# The saved-filters fixture (plan §5 S2.2c): what v3's `GET /filters` and its two POSTs print, captured
# once and committed as test/fixtures/php-filters.json.
#
#     v4/scripts/gen-filters-fixture.sh          # regenerate test/fixtures/php-filters.json
#     v4/scripts/gen-filters-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the dataset come from `gen-list-fixture.sh` (S2.2b), whose state script
# this one runs first, so `describe()` has a location PATH and a tag in use.
#
# The sequence matters and the fixture records it: every answer is captured in the order v4's test
# replays it, because the POSTs change the database (three creates, a rename, a delete). Each step is
# recorded with its method, its posted fields, whether it asked for JSON, and any setting it needs set
# first, so the replay is the same requests against the same rows — not a set of pages whose order is
# guessed.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-filters.json"
PORT=${PORT:-8098}

SOURCES=(
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Controllers/FilterController.php"
  "modules/Catalog/SavedFilters.php"
  "modules/Catalog/ListFilters.php"
  "modules/Catalog/Calendar.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Viewer.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/Version.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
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

if [ "${1:-}" = "--check" ]; then
  if [ ! -f "$OUT" ]; then
    echo "missing $OUT: run v4/scripts/gen-filters-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-filters-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-filters.XXXXXX)
SERVER_LOG="$DATA/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$DATA"
}
trap cleanup EXIT

find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA/data"
export DB_DRIVER=sqlite
export APP_PASSWORD=${APP_PASSWORD:-fixture-password}
export TZ=UTC
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export PAGE_SIZE=4
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

# The same catalog the list fixture describes, then the viewer account this page's 403 needs.
"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json" >/dev/null
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state.json" viewer-password

GARAGE=$(node -e 'const d=require(process.argv[1]);console.log(d.locations.find(r=>r.name==="Garage").id)' "$DATA/dataset.json")
WINTER=$(node -e 'const d=require(process.argv[1]);console.log(d.tags.find(r=>r.name==="winter").id)' "$DATA/dataset.json")
TOOLS=$(node -e 'const d=require(process.argv[1]);console.log(d.categories.find(r=>r.name==="Tools").id)' "$DATA/dataset.json")

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
VIEWER_JAR="$DATA/viewer-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf` — `form` is urlencoded (`-` for none), `json` is `1`
# when the request asks for the fetch arm, `setup` is a setting to store first (`-` for none), `who` is
# the session that sent it (`admin`, `viewer` or `anon`), and `csrf` says whether the request carried
# the token at all (the two `419` cases do not).
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" >> "$DATA/steps.jsonl"
}

sign_in() { # jar username password
  local jar="$1" user="$2" pass="$3"
  curl -sS -c "$jar" -b "$jar" -o /dev/null -X POST \
    -H "Origin: $BASE" -H "Referer: $BASE/login" \
    --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
  curl -sS -c "$jar" -b "$jar" -o "$DATA/login-$user.html" "$BASE/login"
  local tok
  tok=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/login-$user.html" | head -1)
  [ -n "$tok" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
  curl -sS -c "$jar" -b "$jar" -o /dev/null -D "$DATA/login-$user.headers" \
    -H "Origin: $BASE" -H "Referer: $BASE/login" \
    --data-urlencode "csrf=$tok" --data-urlencode "username=$user" \
    --data-urlencode "password=$pass" "$BASE/login"
  grep -qi "^location: /" "$DATA/login-$user.headers" ||
    { echo "sign-in for $user did not redirect: see $DATA/login-$user.headers" >&2; exit 1; }
}

sign_in "$JAR" admin "$APP_PASSWORD"
sign_in "$VIEWER_JAR" viewer viewer-password

# The session tokens every POST carries, read from each signed-in shell rather than typed: the admin's
# and the viewer's are different sessions and a token from the wrong one is a 419, not the answer.
page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/filters"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] || { echo "no CSRF token on a filters page" >&2; exit 1; }
# The settings as they are BEFORE the sequence: one step later in this script changes
# `saved_filters_max` to reach the limit, and the replay needs the value the first answers saw.
curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# One captured answer: records the step, then performs the request. `jar` is which session sends it
# (`-` for none), `json` adds the fetch arm's `Accept`, `csrf` is `0` to leave the token out.
answer() { # state method path form json setup jar csrf [curl args…]
  local state="$1" method="$2" path="$3" form="$4" json="$5" setup="$6" jar="$7" csrf="$8"
  shift 8
  # A step that needs a setting stored first (`setting:<name>=<json value>`): written straight into the
  # capture's database, exactly as the settings pages write it, so the answer is v3's under that value.
  if [ "$setup" != "-" ]; then
    case "$setup" in
      setting:*)
        local kv="${setup#setting:}"
        "$PHP" -r '$db = new SQLite3($argv[1]); $s = $db->prepare("UPDATE settings SET value = ? WHERE name = ?");
          $s->bindValue(1, $argv[3]); $s->bindValue(2, $argv[2]); $s->execute();' \
          "$DATA_DIR/catalog.sqlite" "${kv%%=*}" "${kv#*=}"
        ;;
      *) echo "unknown setup: $setup" >&2; exit 1 ;;
    esac
  fi
  local args=(-sS -D "$DATA/$state.headers" -o "$DATA/$state.body" -X "$method")
  if [ "$jar" != "-" ]; then
    args+=(-c "$jar" -b "$jar")
    if [ "$csrf" != "0" ] && [ "$method" = "POST" ]; then
      if [ "$csrf" = "viewer" ]; then
        args+=(--data-urlencode "csrf=$VIEWER_CSRF")
      else
        args+=(--data-urlencode "csrf=$ADMIN_CSRF")
      fi
    fi
  fi
  if [ "$form" != "-" ]; then
    local pair
    # `|| [ -n "$pair" ]`: `read` returns 1 at EOF and `printf` leaves the last field without a
    # trailing newline, so without the second test the LAST field of every form is silently dropped —
    # which is how this script first captured `sort=value` and `tag=4` as if they had not been sent.
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] && args+=(--data-urlencode "$pair")
    done < <(printf '%s' "$form" | tr '&' '\n')
  fi
  if [ "$json" = "1" ]; then
    args+=(-H "Accept: application/json")
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  if [ "$jar" = "-" ] && [ "${#args[@]}" -gt 0 ]; then
    args+=(-b "apotheke_consent=v1")
  fi
  if [ "$method" = "HEAD" ]; then
    # `-X HEAD` makes curl wait for a body a HEAD answer never carries; `-I` is the request, and its
    # output (the header block) is discarded: a HEAD answer's body file is simply absent.
    curl -sS -b "$jar" -c "$jar" -D "$DATA/$state.headers" -o /dev/null -I "$@" "$BASE$path"
  else
    curl "${args[@]}" "$@" "$BASE$path"
  fi
  local who=anon
  if [ "$jar" = "$JAR" ]; then who=admin; elif [ "$jar" = "$VIEWER_JAR" ]; then who=viewer; fi
  local sent=0
  if [ "$method" = "POST" ] && [ "$csrf" != "0" ]; then sent=1; fi
  step "$state" "$method" "$path" "$form" "$json" "$setup" "$who" "$sent"
}

LONG=$(printf 'x%.0s' $(seq 1 70))

# --- zero saved ---------------------------------------------------------------------------------
answer filtersEmpty GET /filters - 0 - "$JAR" 1
answer filtersHead HEAD /filters - 0 - "$JAR" 1
# The page arm of a refusal goes through v3's exception handler (`PlainHandler`): the app's error page.
answer createNoName POST /filters "name=&q=garage" 0 - "$JAR" 1
answer createNoNameJson POST /filters "name=&q=garage" 1 - "$JAR" 1
answer createNoQuery POST /filters "name=Just a name" 0 - "$JAR" 1

# --- three saved --------------------------------------------------------------------------------
# `q` + `sort`: the redirect carries the normalised query and the new id.
answer createOk POST /filters "name=Garage things&q=garage&sort=value" 0 - "$JAR" 1
# The fetch arm's success: `{ok:true, id, html}` with the chips re-rendered.
answer createOkJson POST /filters "name=Winter shelf&loc=$GARAGE&tag=$WINTER" 1 - "$JAR" 1
# Duplicate is `name_key` (fold), not the raw name: `garage THINGS` collides with `Garage things`.
answer duplicatePage POST /filters "name=garage THINGS&q=garage" 0 - "$JAR" 1
answer duplicateJson POST /filters "name=garage THINGS&q=garage" 1 - "$JAR" 1
# `cleanLine(name, 60)`: seventy characters are stored as sixty.
answer createTrimmed POST /filters "name=$LONG&cat=$TOOLS" 0 - "$JAR" 1

# The page with three, including the one whose query carries a location, a tag and a sort.
answer filtersThree GET /filters - 0 - "$JAR" 1

# Renaming a filter to its own name is allowed (`name($name, $id)`); to another's is a 409.
answer renameSelf POST /filters/1/rename "name=Garage things" 0 - "$JAR" 1
answer renameOk POST /filters/1/rename "name=Garage gear" 0 - "$JAR" 1
answer filtersRenamed GET "/filters?done=renamed" - 0 - "$JAR" 1
answer renameDuplicate POST /filters/2/rename "name=Garage gear" 0 - "$JAR" 1
answer deleteOk POST /filters/3/delete - 0 - "$JAR" 1
answer filtersDeleted GET "/filters?done=deleted" - 0 - "$JAR" 1
# A missing id is rethrown: the exception handler's 404 page, not the filters page.
answer actNotFound POST /filters/999/delete - 0 - "$JAR" 1

# --- refusals -----------------------------------------------------------------------------------
# Two saved filters left and the limit at two: the third is full before the name is even looked at.
answer limitJson POST /filters "name=Fourth&q=hammer" 1 "setting:saved_filters_max=2" "$JAR" 1
# No token: `sessioncsrf` answers 419 before the handler on both POSTs.
answer createNoCsrf POST /filters "name=No token&q=garage" 0 - "$JAR" 0
answer renameNoCsrf POST /filters/1/rename "name=Nope" 0 - "$JAR" 0
# A viewer may read the page and may not save: 403 from the permission filter.
answer filtersViewer GET /filters - 0 - "$VIEWER_JAR" 1
answer createViewer POST /filters "name=Viewer&q=garage" 0 - "$VIEWER_JAR" viewer
# Signed out: the permission filter's own answer, whatever it is.
answer filtersSignedOut GET /filters - 0 - - 0
answer createSignedOut POST /filters "name=Anon&q=garage" 0 - - 0

TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/filtersEmpty.body" | head -1)
[ -n "$TOKEN" ] || { echo "no CSRF token on the filters page" >&2; exit 1; }
printf '%s' "$TOKEN" > "$DATA/csrf.txt"
# The viewer's page prints the viewer's token, which is a different session's: both are normalised,
# or the viewer's page could not be compared at all.
VIEWER_TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/filtersViewer.body" | head -1)
[ -n "$VIEWER_TOKEN" ] || { echo "no CSRF token on the viewer's filters page" >&2; exit 1; }
printf '%s' "$VIEWER_TOKEN" > "$DATA/viewer-csrf.txt"

printf '%s' "$BASE" > "$DATA/base.txt"

node "$ROOT/v4/scripts/gen-filters-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" "${SOURCES[@]}"
