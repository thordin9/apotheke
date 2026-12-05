#!/bin/bash
# The taxonomy fixture (plan §5 S2.2d): what v3's `GET /locations`, `GET /categories`, their POSTs and
# the delete confirmation print, captured once and committed as test/fixtures/php-taxonomy.json.
#
#     v4/scripts/gen-taxonomy-fixture.sh          # regenerate test/fixtures/php-taxonomy.json
#     v4/scripts/gen-taxonomy-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the dataset come from `gen-list-fixture.sh` (S2.2b), whose state script
# this one runs first, so the pages print the same counts the list does.
#
# The sequence matters and the fixture records it: every answer is captured in the order v4's test
# replays it, because the POSTs change the database (creates, a rename, a default, a move, two deletes).
# Each step is recorded with its method, its posted fields, whether it asked for JSON, and the session
# that sent it, so the replay is the same requests against the same rows.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-taxonomy.json"
PORT=${PORT:-8099}

SOURCES=(
  "modules/Taxonomy/Controllers/ManageController.php"
  "modules/Taxonomy/Views/ManageView.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Activity/ActivityLogger.php"
  "modules/Core/Libraries/ItemHistory.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/Version.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Exceptions/UserError.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Viewer.php"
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
    echo "missing $OUT: run v4/scripts/gen-taxonomy-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-taxonomy-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-taxonomy.XXXXXX)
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
"$PHP" "$ROOT/v4/scripts/taxonomy-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state.json" viewer-password

id_of() { # kind name
  node -e 'const d=require(process.argv[1]);const k=process.argv[2],n=process.argv[3];
    const row=d[k].find(r=>r.name===n); if(!row){console.error("no "+k+" "+n);process.exit(1);} console.log(row.id)' \
    "$DATA/dataset.json" "$1" "$2"
}
GARAGE=$(id_of locations Garage)
SHELF=$(id_of locations "Shelf 2")
BOX10=$(id_of locations "Box 10")
ATTIC=$(id_of locations Attic)
TOOLS=$(id_of categories Tools)
FOOD=$(id_of categories Food)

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

# `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf`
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

page_token() { # jar out path
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE$3"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html" /locations)
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html" /locations)
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] || { echo "no CSRF token on a manage page" >&2; exit 1; }

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

answer() { # state method path form json setup jar csrf [curl args…]
  local state="$1" method="$2" path="$3" form="$4" json="$5" setup="$6" jar="$7" csrf="$8"
  shift 8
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
    # `|| [ -n "$pair" ]`: `read` returns 1 at EOF and `printf` leaves the last field without a trailing
    # newline, so without the second test the LAST field of every form is silently dropped.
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

# --- the two index pages -------------------------------------------------------------------------
answer locationsIndex GET /locations - 0 - "$JAR" 1
answer locationsHead HEAD /locations - 0 - "$JAR" 1
answer categoriesIndex GET /categories - 0 - "$JAR" 1

# --- adds ----------------------------------------------------------------------------------------
# A new name: 303 to `?done=added#loc-<id>`.
answer createOk POST /locations "name=Basement" 0 - "$JAR" 1
# The same name in another case is FOUND, not added twice (`name_key`), and says so.
answer createExists POST /locations "name=basement" 0 - "$JAR" 1
# A name the seed already has.
answer createSeedName POST /locations "name=Garage" 0 - "$JAR" 1
# `validName()`: whitespace is not a name — the page, at 422, with the message.
answer createEmpty POST /locations "name=   " 0 - "$JAR" 1
# The fetch arm: `{ok:true, id, name, created}`.
answer createJson POST /locations "name=Pantry" 1 - "$JAR" 1
answer createJsonExists POST /locations "name=PANTRY" 1 - "$JAR" 1
# Under a parent: the `parent` field is what `createUnder()` reads.
answer createUnder POST /locations "name=Bin&parent=$SHELF" 0 - "$JAR" 1
# A parent that is gone: `failed()`'s 422 page.
answer createMissingParent POST /locations "name=Bin 2&parent=9999" 0 - "$JAR" 1
# A category add ignores `parent` entirely (the form has no such field, and v3 reads it only for locations).
answer createCategory POST /categories "name=Garden&parent=$SHELF" 0 - "$JAR" 1
answer categoriesAfterCreate GET "/categories?done=added" - 0 - "$JAR" 1

# The list after the adds: the new rows, the tree, and the unassigned hint.
answer locationsAfterCreate GET "/locations?done=added" - 0 - "$JAR" 1

# --- renames -------------------------------------------------------------------------------------
# The ids the adds produced are read from the pages themselves, not guessed: the anchor is in the
# redirect's `Location`, which is the answer the step above captured.
REDIRECT_OF() { sed -n 's/^[Ll]ocation: .*#loc-\([0-9]*\).*$/\1/p' "$DATA/$1.headers" | head -1; }
BASEMENT=$(REDIRECT_OF createOk)
# The fetch arm answers `{ok:true, id, name, created}` and no `Location`, so its id is in its body.
PANTRY=$(sed -n 's/.*"id":\([0-9]*\).*/\1/p' "$DATA/createJson.body" | head -1)
[ -n "$BASEMENT" ] && [ -n "$PANTRY" ] || { echo "no id in a create's Location" >&2; exit 1; }

answer renameOk POST "/locations/$BASEMENT/rename" "name=Cellar" 0 - "$JAR" 1
# A name another row holds: the 409 page, carrying the STORED spelling.
answer renameDuplicate POST "/locations/$BASEMENT/rename" "name=Attic" 0 - "$JAR" 1
answer renameEmpty POST "/locations/$BASEMENT/rename" "name=" 0 - "$JAR" 1
answer renameJsonOk POST "/locations/$BASEMENT/rename" "name=Celler" 1 - "$JAR" 1
answer renameJsonOk2 POST "/locations/$BASEMENT/rename" "name=Cellar" 1 - "$JAR" 1

# --- the default ---------------------------------------------------------------------------------
answer defaultOn POST "/locations/$BASEMENT/default" "on=1" 0 - "$JAR" 1
answer locationsDefault GET "/locations?done=default" - 0 - "$JAR" 1
answer defaultOff POST "/locations/$BASEMENT/default" "on=0" 0 - "$JAR" 1
# No `on` at all reads as `on=1` (`:119`).
answer defaultNoField POST "/locations/$BASEMENT/default" - 0 - "$JAR" 1

# --- moves ---------------------------------------------------------------------------------------
answer parentOk POST "/locations/$PANTRY/parent" "parent=$ATTIC" 0 - "$JAR" 1
answer parentJson POST "/locations/$PANTRY/parent" "parent=" 1 - "$JAR" 1
answer parentCycle POST "/locations/$GARAGE/parent" "parent=$BOX10" 0 - "$JAR" 1
answer parentSelf POST "/locations/$GARAGE/parent" "parent=$GARAGE" 0 - "$JAR" 1
answer parentMissing POST "/locations/$PANTRY/parent" "parent=9999" 0 - "$JAR" 1
# `Pick a location.` is thrown before the try: the exception handler's page, not the list's.
answer parentBadValue POST "/locations/$PANTRY/parent" "parent=abc" 0 - "$JAR" 1
# A category has no parent: `Page not found.` from the same branch.
answer categoryParentAct POST "/categories/$FOOD/parent" "parent=" 0 - "$JAR" 1

# --- the delete confirmation ---------------------------------------------------------------------
answer confirmDeleteShelf GET "/locations/$SHELF/delete" - 0 - "$JAR" 1
answer confirmDeleteCategory GET "/categories/$TOOLS/delete" - 0 - "$JAR" 1
answer confirmDeleteHead HEAD "/locations/$SHELF/delete" - 0 - "$JAR" 1

# --- deletes -------------------------------------------------------------------------------------
# No choice and items present: ask first (303 to the confirmation page).
answer deleteAsk POST "/locations/$SHELF/delete" - 0 - "$JAR" 1
# Move the items: 303 `?done=deleted`.
answer deleteMove POST "/locations/$SHELF/delete" "action=move&target=$ATTIC" 0 - "$JAR" 1
answer locationsAfterDelete GET "/locations?done=deleted" - 0 - "$JAR" 1
# A target that is the entry itself: `Pick another location …`, the exception handler's page.
answer deleteBadTarget POST "/locations/$GARAGE/delete" "action=move&target=$GARAGE" 0 - "$JAR" 1
# Unassign: the category's items lose it, the items stay.
answer deleteUnassign POST "/categories/$TOOLS/delete" "action=unassign" 0 - "$JAR" 1
answer categoriesAfterDelete GET "/categories?done=deleted" - 0 - "$JAR" 1
# An empty entry deletes on a bare POST (no action, n = 0).
answer deleteEmptyEntry POST "/locations/$PANTRY/delete" - 0 - "$JAR" 1
# A missing entry is rethrown: `Location not found.` on the exception handler's page.
answer actNotFound POST "/locations/9999/delete" - 0 - "$JAR" 1

# --- the four rows `notFound` serves -------------------------------------------------------------
answer notFoundGetRename GET "/locations/$BASEMENT/rename" - 0 - "$JAR" 1
answer notFoundGetBare GET "/locations/$BASEMENT" - 0 - "$JAR" 1
answer notFoundCategoryBare GET "/categories/$FOOD" - 0 - "$JAR" 1
answer notFoundMissing GET "/locations/9999" - 0 - "$JAR" 1
answer notFoundPostBare POST "/locations/$BASEMENT" - 0 - "$JAR" 1

# --- refusals ------------------------------------------------------------------------------------
answer locationsViewer GET /locations - 0 - "$VIEWER_JAR" 1
answer createViewer POST /locations "name=Viewer" 0 - "$VIEWER_JAR" viewer
answer locationsSignedOut GET /locations - 0 - - 0
answer createSignedOut POST /locations "name=Anon" 0 - - 0
answer createNoCsrf POST /locations "name=No token" 0 - "$JAR" 0
answer deleteNoCsrf POST "/categories/$FOOD/delete" "action=unassign" 0 - "$JAR" 0

TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/locationsIndex.body" | head -1)
[ -n "$TOKEN" ] || { echo "no CSRF token on the locations page" >&2; exit 1; }
printf '%s' "$TOKEN" > "$DATA/csrf.txt"
VIEWER_TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/locationsViewer.body" | head -1)
[ -n "$VIEWER_TOKEN" ] || { echo "no CSRF token on the viewer's locations page" >&2; exit 1; }
printf '%s' "$VIEWER_TOKEN" > "$DATA/viewer-csrf.txt"

# The rows as the capture LEFT them, so the replay's own end state can be compared with v3's.
"$PHP" -r '$db = new SQLite3($argv[1]);
  $out = [];
  foreach (["locations" => "SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id",
            "categories" => "SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id",
            "items" => "SELECT id, name, location_id, category_id FROM items ORDER BY id",
            "activity" => "SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id"] as $k => $sql) {
    $q = $db->query($sql); $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $rows[] = $r; }
    $out[$k] = $rows;
  }
  file_put_contents($argv[2], json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
  echo "final: " . count($out["locations"]) . " locations, " . count($out["activity"]) . " activity rows\n";' \
  "$DATA_DIR/catalog.sqlite" "$DATA/final.json"

printf '%s' "$BASE" > "$DATA/base.txt"

node "$ROOT/v4/scripts/gen-taxonomy-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" "${SOURCES[@]}"
