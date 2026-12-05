#!/bin/bash
# The favourites fixture (plan §5 S2.2f): what v3's star (`POST /item/{id}/fav`), its
# "clear recently viewed" (`POST /recent/clear`) and the list page's strip print, captured once and
# committed as test/fixtures/php-favourites.json.
#
#     v4/scripts/gen-favourites-fixture.sh          # regenerate test/fixtures/php-favourites.json
#     v4/scripts/gen-favourites-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the dataset come from `gen-list-fixture.sh` (S2.2b).
#
# The strip is captured, not synthesised: three item pages are opened through v3's own `/item/{id}`,
# whose `record()` mints the `apo_dev` device id and writes the `recent_views` rows. The id is then read
# back out of the database — it is the cookie the replay must send — and the rows are dumped, because
# v4 has no item page yet to record them again. That is the one place this fixture describes state
# rather than a page.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-favourites.json"
PORT=${PORT:-8099}

SOURCES=(
  "modules/Favourites/Controllers/FavouriteController.php"
  "modules/Favourites/Favourites.php"
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Controllers/ItemController.php"
  "modules/Catalog/Controllers/ListController.php"
  "modules/Catalog/ItemList.php"
  "modules/Catalog/ListFilters.php"
  "modules/Catalog/RecentItems.php"
  "modules/Search/SearchIndex.php"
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
    echo "missing $OUT: run v4/scripts/gen-favourites-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-favourites-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-favourites.XXXXXX)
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

# The catalog the list fixture describes, the viewer account, and the role no built-in one gives:
# a signed-in account without `view`, which is the only way to reach `recent/clear`'s 403.
"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json" >/dev/null
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-viewer.json" viewer-password >/dev/null
"$PHP" "$ROOT/v4/scripts/favourites-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-nobody.json" prep >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
VIEWER_JAR="$DATA/viewer-jar"
NOBODY_JAR="$DATA/nobody-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf\tdevice` — `form` is urlencoded (`-` for none),
# `json` is `1` when the request asks for the fetch arm, `setup` is a setting to store first (`-` for
# none), `who` is the session that sent it (`admin`, `viewer`, `nobody` or `anon`), `csrf` says whether
# the request carried the token at all, and `device` says whether the jar carried `apo_dev` at that
# moment — the strip is drawn from that cookie, so the replay has to send it back.
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" >> "$DATA/steps.jsonl"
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
sign_in "$NOBODY_JAR" nobody nobody-password

# The session tokens every POST carries, read from each signed-in shell rather than typed.
page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
# `nobody` may not read a page at all (it lacks `view`), so its token comes from the API's own
# session read, which needs no permission — the same `SessionToken` the pages print.
NOBODY_CSRF=$(curl -sS -b "$NOBODY_JAR" -c "$NOBODY_JAR" "$BASE/api/v1/session" |
  node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{process.stdout.write(String((JSON.parse(s).csrf_token??"")))})')
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] && [ -n "$NOBODY_CSRF" ] ||
  { echo "no CSRF token on a shell page" >&2; exit 1; }

# The settings as they are BEFORE the sequence: one step later changes `recent_limit`, and the replay
# needs the value the first answers saw.
curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# --- the views the strip is drawn from ----------------------------------------------------------
# v3's own `ItemController::show()` records each view (`record()`), minting `apo_dev` on the first.
# The page itself is not captured — v4 has no item page yet (S2.2e) — only the state it leaves.
for id in 3 1 6; do
  curl -sS -b "$JAR" -c "$JAR" -o "$DATA/item-$id.html" "$BASE/item/$id"
done
DEVICE=$("$PHP" -r '$db = new SQLite3($argv[1]); $r = $db->query("SELECT scope FROM recent_views LIMIT 1")->fetchArray(SQLITE3_ASSOC);
  echo $r === false ? "" : substr($r["scope"], 2);' "$DATA_DIR/catalog.sqlite")
[ -n "$DEVICE" ] || { echo "the item pages recorded no view" >&2; exit 1; }

# The rows those visits left, plus the accounts: the replay's starting state.
"$PHP" "$ROOT/v4/scripts/favourites-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state.json" recent >/dev/null

# One captured answer: records the step, then performs the request. `jar` is which session sends it
# (`-` for none), `json` adds the fetch arm's `Accept`, `csrf` is `0` to leave the token out.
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
      case "$csrf" in
        viewer) args+=(--data-urlencode "csrf=$VIEWER_CSRF") ;;
        nobody) args+=(--data-urlencode "csrf=$NOBODY_CSRF") ;;
        *) args+=(--data-urlencode "csrf=$ADMIN_CSRF") ;;
      esac
    fi
  fi
  if [ "$form" != "-" ]; then
    local pair
    # `|| [ -n "$pair" ]`: `read` returns 1 at EOF and `printf` leaves the last field without a
    # trailing newline, so without the second test the LAST field of every form is silently dropped.
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] && args+=(--data-urlencode "$pair")
    done < <(printf '%s' "$form" | tr '&' '\n')
  fi
  if [ "$json" = "1" ]; then
    args+=(-H "Accept: application/json")
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  if [ "$jar" = "-" ]; then
    args+=(-b "apotheke_consent=v1")
  fi
  curl "${args[@]}" "$@" "$BASE$path"
  local who=anon
  if [ "$jar" = "$JAR" ]; then who=admin; elif [ "$jar" = "$VIEWER_JAR" ]; then who=viewer; elif [ "$jar" = "$NOBODY_JAR" ]; then who=nobody; fi
  local sent=0
  if [ "$method" = "POST" ] && [ "$csrf" != "0" ]; then sent=1; fi
  local device=0
  if [ "$jar" != "-" ] && grep -q "apo_dev" "$jar" 2>/dev/null; then device=1; fi
  step "$state" "$method" "$path" "$form" "$json" "$setup" "$who" "$sent" "$device"
}

# --- the strip ----------------------------------------------------------------------------------
# A device that has never opened an item: no cookie, no strip, and the answer must not set one.
answer listNoRecent GET / - 0 - "$VIEWER_JAR" 1
# Three views, newest first: Notebook (6), Hammer (1), Saw (3).
answer listRecent GET / - 0 - "$JAR" 1
# The star, then the same page: the strip's own marker follows the row.
answer starOnJson POST /item/3/fav "on=1" 1 - "$JAR" 1
answer listAfterStar GET / - 0 - "$JAR" 1
# An absent `on` toggles: item 1 is starred in the dataset, so this UNstars it.
answer starToggleJson POST /item/1/fav - 1 - "$JAR" 1
# `0` unstars; a list reads as `"Array"`, which is not `1`, so it unstars too.
answer starOffJson POST /item/3/fav "on=0" 1 - "$JAR" 1
answer starListJson POST /item/3/fav "on=1&on=0" 1 - "$JAR" 1
# The page arm: the posted `back` when it is this app's own, else the item's own page.
answer starBackRoot POST /item/3/fav "on=1&back=/" 0 - "$JAR" 1
answer starBackItem POST /item/3/fav "on=1&back=/item/1" 0 - "$JAR" 1
answer starBackQuery POST /item/3/fav "on=1&back=/?q=hammer" 0 - "$JAR" 1
answer starBackForeign POST /item/3/fav "on=1&back=https://evil.example/" 0 - "$JAR" 1
# A missing item is a 404 before the JSON question is asked; both arms answer the error page.
answer starMissingPage POST /item/999/fav "on=1" 0 - "$JAR" 1
answer starMissingJson POST /item/999/fav "on=1" 1 - "$JAR" 1

# `recent_limit` caps the strip; the next step restores it for the pages after.
answer listLimit GET / - 0 "setting:recent_limit=2" "$JAR" 1
answer listRestored GET / - 0 "setting:recent_limit=8" "$JAR" 1

# --- clearing -----------------------------------------------------------------------------------
answer clearRecentPage POST /recent/clear - 0 - "$JAR" 1
answer listAfterClear GET / - 0 - "$JAR" 1
answer clearRecentJson POST /recent/clear - 1 - "$JAR" 1

# --- refusals -----------------------------------------------------------------------------------
# No token: `sessioncsrf` answers 419 before the handler on both POSTs.
answer starNoCsrf POST /item/3/fav "on=1" 0 - "$JAR" 0
answer clearNoCsrf POST /recent/clear - 0 - "$JAR" 0
# A viewer has `view` and not `edit`: the star is 403.
answer starViewer POST /item/3/fav "on=1" 0 - "$VIEWER_JAR" viewer
# `nobody` has neither: `recent/clear` needs `view`, so it is 403 without touching a row.
answer clearNobody POST /recent/clear - 0 - "$NOBODY_JAR" nobody
# Signed out: the permission filter's own answer, whatever it is.
answer starSignedOut POST /item/3/fav "on=1" 0 - - 0
answer clearSignedOut POST /recent/clear - 0 - - 0

printf '%s' "$ADMIN_CSRF" > "$DATA/csrf.txt"
printf '%s' "$VIEWER_CSRF" > "$DATA/viewer-csrf.txt"
printf '%s' "$NOBODY_CSRF" > "$DATA/nobody-csrf.txt"
printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$DEVICE" > "$DATA/device.txt"

node "$ROOT/v4/scripts/gen-favourites-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" "${SOURCES[@]}"
