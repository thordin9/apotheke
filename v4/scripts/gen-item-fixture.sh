#!/bin/bash
# The item fixture (plan §5 S2.2e-1): what v3's `GET /item/{id}` prints, captured once and committed
# as test/fixtures/php-item.json.
#
#     v4/scripts/gen-item-fixture.sh          # regenerate test/fixtures/php-item.json
#     v4/scripts/gen-item-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b), and the items,
# photos, attachments and history from `item-fixture-state.php` (this slice).
#
# The `Set-Cookie` this page answers with is part of the capture: the FIRST view of an item mints the
# `apo_dev` device id (`Favourites::record()`), a later view with the cookie carried back must not, and
# neither may a fetch or a request without consent. The line's value is random, so the writer records
# its attributes and the spec compares those rather than a digest.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-item.json"
PORT=${PORT:-8099}

SOURCES=(
  "modules/Catalog/Controllers/ItemController.php"
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Items/PhotoRepository.php"
  "modules/Catalog/Views/ItemView.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Activity/ActivityLog.php"
  "modules/Activity/Views/ActivityView.php"
  "modules/Notes/MarkdownRenderer.php"
  "modules/Core/Http/CookieConsent.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Libraries/Text.php"
  "modules/Favourites/Favourites.php"
  "modules/Catalog/RecentItems.php"
  "modules/Catalog/Calendar.php"
  "modules/Catalog/ItemList.php"
  "modules/Catalog/ListFilters.php"
  "modules/Search/SearchIndex.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Viewer.php"
  "modules/Core/Libraries/Version.php"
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
    echo "missing $OUT: run v4/scripts/gen-item-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-item-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-item.XXXXXX)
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
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export PAGE_SIZE=4
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json" >/dev/null
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-viewer.json" viewer-password >/dev/null
"$PHP" "$ROOT/v4/scripts/favourites-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-nobody.json" prep >/dev/null
"$PHP" "$ROOT/v4/scripts/item-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state.json" >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
JAR2="$DATA/jar2"
VIEWER_JAR="$DATA/viewer-jar"
NOBODY_JAR="$DATA/nobody-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tjson\tjar\twho\tcookie` — `who` is the session that sent it
# (`admin`, `admin2`, `viewer`, `nobody` or `anon`), and `cookie` is `device` when the jar carried
# `apo_dev`, `none` when it was sent with a consent cookie but no device id, `all` when the jar was
# used whole, and `no-cookie` when the request carried no cookie at all.
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" >> "$DATA/steps.jsonl"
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
sign_in "$JAR2" admin "$APP_PASSWORD"
sign_in "$VIEWER_JAR" viewer viewer-password
sign_in "$NOBODY_JAR" nobody nobody-password

# The session token each shell prints, read from the API's own read so no page is fetched first.
session_token() { # jar out
  curl -sS -b "$1" -c "$1" "$BASE/api/v1/session" |
    node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{process.stdout.write(String((JSON.parse(s).csrf_token??"")))})' > "$2"
  [ -s "$2" ] || { echo "no session token for $2" >&2; exit 1; }
}
session_token "$JAR" "$DATA/csrf-admin.txt"
session_token "$JAR2" "$DATA/csrf-admin2.txt"
session_token "$VIEWER_JAR" "$DATA/csrf-viewer.txt"
session_token "$NOBODY_JAR" "$DATA/csrf-nobody.txt"

# The settings as they are BEFORE the sequence (nothing here changes them, but the page's bytes are a
# function of these values and the spec seeds them).
curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# One captured answer. `jar` is which session sends it: a path, `none` (consent only), or `no-cookie`.
# `json` adds the fetch arm's `Accept`. HEAD is sent with `-I` so curl does not wait for a body.
answer() { # state method path json jar who cookie [curl args…]
  local state="$1" method="$2" path="$3" json="$4" jar="$5" who="$6" cookie="$7"
  shift 7
  local had=no
  if [ "$jar" != "no-cookie" ] && [ "$jar" != "none" ] && grep -q "apo_dev" "$jar" 2>/dev/null; then had=device; fi
  [ "$jar" = "none" ] && had=none
  [ "$jar" = "no-cookie" ] && had=no-cookie
  local args=(-sS -D "$DATA/$state.headers" -o "$DATA/$state.body")
  if [ "$method" != "HEAD" ]; then
    args+=(-X "$method")
  fi
  if [ "$jar" = "no-cookie" ]; then
    args+=(-H "Cookie:")
  elif [ "$jar" = "none" ]; then
    args+=(-H "Cookie: apotheke_consent=v1")
  else
    args+=(-c "$jar" -b "$jar")
  fi
  if [ "$method" = "HEAD" ]; then
    args+=(-I -o /dev/null)
    : > "$DATA/$state.body"
  fi
  if [ "$json" = "1" ]; then
    args+=(-H "Accept: application/json")
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  curl "${args[@]}" "$@" "$BASE$path"
  step "$state" "$method" "$path" "$json" "$jar" "$who" "$had"
}

# --- the page's own state: photos, attachments, history -------------------------------------------
# The FIRST view mints the device cookie; the second, with it carried back, must not.
answer itemPhotos GET /item/1 0 "$JAR" admin none
answer itemPhotosAgain GET /item/1 0 "$JAR" admin none
# A fetch never records, and the jar has no device id yet, so no Set-Cookie at all.
answer itemJson GET /item/1 1 "$JAR2" admin2 none
# ...and the same jar's next plain view does record, which is the contrast that proves it.
answer itemJsonThenPage GET /item/1 0 "$JAR2" admin2 none
answer itemOnePhoto GET /item/4 0 "$JAR" admin device
answer itemNoPhoto GET /item/2 0 "$JAR" admin device
answer itemOverdue GET /item/3 0 "$JAR" admin device
answer itemSoon GET /item/5 0 "$JAR" admin device
answer itemTrail GET /item/4 0 "$JAR" admin device
answer itemMarkdown GET /item/7 0 "$JAR" admin device
# `?p=` is `max(0, int)`, then clamped to the last photo: 2 is the third of three, 99 the last, -1 the first.
answer itemP2 GET "/item/1?p=2" 0 "$JAR" admin device
answer itemP99 GET "/item/1?p=99" 0 "$JAR" admin device
answer itemPNegative GET "/item/1?p=-1" 0 "$JAR" admin device
# The four toasts, in v3's order of precedence.
answer itemUndone GET "/item/1?undone=1" 0 "$JAR" admin device
answer itemEdited GET "/item/1?edited=1" 0 "$JAR" admin device
answer itemReordered GET "/item/1?reordered=1" 0 "$JAR" admin device
answer itemMerged GET "/item/1?merged=Saw" 0 "$JAR" admin device
answer itemUndoneAndEdited GET "/item/1?undone=1&edited=1" 0 "$JAR" admin device

# --- the refusals and the shells ----------------------------------------------------------------
# A missing item is `missing()`: the error page at 404 on BOTH arms — `show()` returns it, it does not
# throw, so the exception handler's JSON shape is never reached here.
answer itemMissing GET /item/999 0 "$JAR" admin device
answer itemMissingJson GET /item/999 1 "$JAR" admin device
answer itemHead HEAD /item/1 0 "$JAR" admin device
# A viewer reads the page with its own role's classes in the shell (D441).
answer itemViewer GET /item/1 0 "$VIEWER_JAR" viewer device
# No `view`: the permission filter's 403, which is not this page's code at all.
answer itemNobody GET /item/1 0 "$NOBODY_JAR" nobody device
# Signed out, with consent: the permission filter's redirect.
answer itemSignedOut GET /item/1 0 none anon none
# No consent at all: no session, no token, and therefore no device cookie either.
answer itemNoConsent GET /item/1 0 no-cookie anon no-cookie

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

node "$ROOT/v4/scripts/gen-item-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
