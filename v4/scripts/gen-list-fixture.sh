#!/bin/bash
# The list page's golden fixture (plan §5 S2.2b): what v3's `GET /` and `GET /stats` print, captured
# once and committed as test/fixtures/php-list.json.
#
#     v4/scripts/gen-list-fixture.sh          # regenerate test/fixtures/php-list.json
#     v4/scripts/gen-list-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1): rendering needs the v3 application to boot, and `AssetUrl::url()` derives a file's `?v=`
# from `md5(mtime . size)`, so every asset's mtime is pinned to 0 before the first render.
#
# Three things this capture fixes that the settings capture did not have to:
#
#   * `APOTHEKE_CLOCK=2026-06-15 09:00:00` — "today", "this week", "this month", the expiry window
#     and the "added" series are all that instant's. The dataset's timestamps are literals around it,
#     and v4 renders under the same frozen clock (`RouterConfig.appClock`).
#   * `PAGE_SIZE=4` for all three drivers' config paths, so six items are a real second page.
#   * A dataset inserted straight into the capture's database by `list-fixture-state.php`, in the
#     shape `tests/Modules/Catalog/CatalogTest.php:290-305` uses. Every row it writes, and the seeded
#     taxonomy around it, is dumped into the fixture so the v4 test starts from the same database.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-list.json"
PORT=${PORT:-8097}

SOURCES=(
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Controllers/ListController.php"
  "modules/Catalog/ItemList.php"
  "modules/Catalog/ListFilters.php"
  "modules/Catalog/Calendar.php"
  "modules/Catalog/RecentItems.php"
  "modules/Catalog/SavedFilters.php"
  "modules/Catalog/Stats.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Search/SearchIndex.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Media/ImageStore.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/Version.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Favourites/Favourites.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Layout/Viewer.php"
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
    echo "missing $OUT: run v4/scripts/gen-list-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-list-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-list.XXXXXX)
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

"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json"

# The ids the requests name, read out of the dataset the test will replay rather than typed here.
GARAGE=$(node -e 'const d=require(process.argv[1]);console.log(d.locations.find(r=>r.name==="Garage").id)' "$DATA/dataset.json")
SHELF=$(node -e 'const d=require(process.argv[1]);console.log(d.locations.find(r=>r.name==="Shelf 2").id)' "$DATA/dataset.json")
BOX10=$(node -e 'const d=require(process.argv[1]);console.log(d.locations.find(r=>r.name==="Box 10").id)' "$DATA/dataset.json")
WINTER=$(node -e 'const d=require(process.argv[1]);console.log(d.tags.find(r=>r.name==="winter").id)' "$DATA/dataset.json")

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
: > "$DATA/steps.jsonl"

curl -sS -c "$JAR" -b "$JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
curl -sS -c "$JAR" -b "$JAR" -o "$DATA/login-form.html" "$BASE/login"
CSRF=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/login-form.html" | head -1)
[ -n "$CSRF" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
curl -sS -c "$JAR" -b "$JAR" -o /dev/null -D "$DATA/login-post.headers" \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "csrf=$CSRF" --data-urlencode "username=admin" \
  --data-urlencode "password=$APP_PASSWORD" "$BASE/login"
grep -qi "^location: /" "$DATA/login-post.headers" ||
  { echo "sign-in did not redirect: see $DATA/login-post.headers" >&2; exit 1; }

# `stats_open=1` goes in the jar rather than in a `-H Cookie` header, which would replace the
# session cookie curl sends from the jar and leave the request signed out.
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tstats_open\t1\n' >> "$JAR"

# The states. `state` is the fixture's key; `path` is the request; any further argument is passed to
# curl (the fetch arm's `Accept`).
capture() { # state path [curl args…]
  local state="$1" path="$2"; shift 2
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$state.headers" -o "$DATA/$state.body" "$@" "$BASE$path"
  node -e '
    const fs = require("fs");
    const [state, path, file] = process.argv.slice(1);
    fs.appendFileSync(file, JSON.stringify({ state, path }) + "\n");
  ' "$state" "$path" "$DATA/steps.jsonl"
}

# The page as a fresh session sees it: six items, four on the first page, the overview open.
capture listDefault "/"
# `?q=garage` — the location PATH, sub-locations included: Garage's own Saw, Shelf 2's Hammer and
# Box 10's Screwdriver set. The `path` the document search folds is "Garage › Shelf 2 › Box 10".
capture listSearch "/?q=garage"
# `?q=screwdrivr` — one typo, the `fixed` note, and `<mark>` in the card. `like`/`fuzzyTerms` finds
# it with no FTS5 and with it.
capture listTypo "/?q=screwdrivr"
# A location filter plus a non-default sort: two chips and value order (4550, 1999, 1250).
capture listFiltered "/?loc=$GARAGE&sort=value"
# The tag filter is `EXISTS (SELECT 1 FROM item_tags …)`, not a LIKE over a joined list.
capture listTag "/?tag=$WINTER"
# Three of the four choice filters at once, intersecting to nothing: the empty state with filters on.
capture listFilteredBad "/?stock=low&exp=expired&lend=out"
# The second page at PAGE_SIZE=4: two items, `#more` hidden.
capture listPaged "/?page=2"
capture listEmpty "/?q=zzzz"
# The fetch arm: the JSON page of cards, the same query as `listDefault`.
capture listFetch "/" -H "Accept: application/json"
# `GET /stats`: the overview's body on its own, with its own `text/html; charset=utf-8`.
capture statsBody "/stats"

# The CSRF token the pages print (the only value normalised away, as in the settings fixture), and
# the settings values the page's own bytes depend on, read out of v3's export so the v4 render is
# driven by them rather than by this script's assumptions.
TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/listDefault.body" | head -1)
[ -n "$TOKEN" ] || { echo "no CSRF token on the list page" >&2; exit 1; }
printf '%s' "$TOKEN" > "$DATA/csrf.txt"

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# Which search engine the capture's database actually has, so "the capture is fts5" is the capture's
# own claim rather than the fixture author's.
FTS=$("$PHP" -r '
  $db = new SQLite3($argv[1], SQLITE3_OPEN_READONLY);
  $r = $db->querySingle("SELECT COUNT(*) FROM sqlite_master WHERE name = \x27search_fts\x27");
  echo (int)$r > 0 ? "fts5" : "like";
' "$DATA_DIR/catalog.sqlite")
printf '%s' "$FTS" > "$DATA/engine.txt"
printf '%s' "$BASE" > "$DATA/base.txt"

node "$ROOT/v4/scripts/gen-list-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" "${SOURCES[@]}"
