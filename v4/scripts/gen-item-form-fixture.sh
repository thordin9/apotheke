#!/bin/bash
# The item FORM fixture (plan §5 S2.2e-2): what v3's `GET /new` and `GET /item/{id}/edit` print,
# captured once and committed as test/fixtures/php-item-form.json.
#
#     v4/scripts/gen-item-form-fixture.sh          # regenerate test/fixtures/php-item-form.json
#     v4/scripts/gen-item-form-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b), and the form's own
# state — one item with every field filled, one with nothing filled, and a role that may create but not
# edit — from `item-form-fixture-state.php` (this slice).
#
# Two of v3's behaviours cannot be seen without moving a setting, so a step may carry `setup`, exactly
# as `gen-filters-fixture.sh` does: the add form prints `new_item_defaults()`, and six of those values
# are settings. The answers before the change see the fresh install's defaults; the answer after it is
# the same page under `default_quantity`/`default_min_qty`/`default_tags`/`default_notes`/
# `default_purchase_today`/`default_expiry_months`, whose `expires_on` is a real calendar computation.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-item-form.json"
PORT=${PORT:-8101}

SOURCES=(
  "modules/Catalog/Controllers/ItemController.php"
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Items/PhotoRepository.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Items/FormAutofill.php"
  "modules/Catalog/Views/ItemView.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Catalog/Calendar.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Libraries/Text.php"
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
    echo "missing $OUT: run v4/scripts/gen-item-form-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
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

DATA=$(mktemp -d /tmp/apotheke-item-form.XXXXXX)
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
# NOT `TZ=UTC`: the `timezone` setting is seeded from the process's zone, and the app's own default is
# Europe/Athens (D451 — a capture's declared environment is read from the app's export, never assumed).
# Leaving TZ alone is what makes this fixture's `timezone` the same value the item page's captures.
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export PAGE_SIZE=4
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json" >/dev/null
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-viewer.json" viewer-password >/dev/null
"$PHP" "$ROOT/v4/scripts/item-form-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state.json" "$DATA/ids.sh" >/dev/null
# shellcheck disable=SC1091
. "$DATA/ids.sh"

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
VIEWER_JAR="$DATA/viewer-jar"
MAKER_JAR="$DATA/maker-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tjson\tsetup\tjar\twho\tcookie`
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
sign_in "$MAKER_JAR" maker maker-password

# The session token each shell prints, read from the API's own read so no page is fetched first.
session_token() { # jar out
  curl -sS -b "$1" -c "$1" "$BASE/api/v1/session" |
    node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{process.stdout.write(String((JSON.parse(s).csrf_token??"")))})' > "$2"
  [ -s "$2" ] || { echo "no session token for $2" >&2; exit 1; }
}
session_token "$JAR" "$DATA/csrf-admin.txt"
session_token "$VIEWER_JAR" "$DATA/csrf-viewer.txt"
session_token "$MAKER_JAR" "$DATA/csrf-maker.txt"

# The settings as they are BEFORE the sequence: two steps later change six of them, and the replay
# needs the values the first answers saw.
curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# One captured answer. `setup` is `-` or a `;`-separated list of `setting:<name>=<json value>`; each is
# written straight into the capture's database, the way the settings pages write it, before the
# request is sent — so the answer is v3's under that value.
answer() { # state method path json setup jar who [curl args…]
  local state="$1" method="$2" path="$3" json="$4" setup="$5" jar="$6" who="$7"
  shift 7
  if [ "$setup" != "-" ]; then
    local pair
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] || continue
      case "$pair" in
        setting:*)
          local kv="${pair#setting:}"
          "$PHP" -r '$db = new SQLite3($argv[1]); $s = $db->prepare("UPDATE settings SET value = ? WHERE name = ?");
            $s->bindValue(1, $argv[3]); $s->bindValue(2, $argv[2]); $s->execute();' \
            "$DATA_DIR/catalog.sqlite" "${kv%%=*}" "${kv#*=}"
          ;;
        *) echo "unknown setup: $pair" >&2; exit 1 ;;
      esac
    done < <(printf '%s' "$setup" | tr ';' '\n')
  fi
  local args=(-sS -D "$DATA/$state.headers" -o "$DATA/$state.body")
  if [ "$method" != "HEAD" ]; then
    args+=(-X "$method")
  fi
  if [ "$jar" = "no-cookie" ]; then
    args+=(-H "Cookie:")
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
  step "$state" "$method" "$path" "$json" "$setup" "$jar" "$who" none
}

# --- the add form: defaults, picks, the barcode and the "Saved" toast ------------------------------
answer formNew GET /new 0 - "$JAR" admin
answer formNewPick GET "/new?loc=$SHELF&cat=$TOOLS" 0 - "$JAR" admin
answer formNewBadPick GET "/new?loc=999999&cat=nope" 0 - "$JAR" admin
# `ItemInput::barcode() :116`: whitespace is stripped and the code is cut at 64 characters.
answer formNewBarcode GET "/new?barcode=4006%203813%2033931" 0 - "$JAR" admin
answer formNewSaved GET "/new?saved=1" 0 - "$JAR" admin
answer formNewSavedMissing GET "/new?saved=999999" 0 - "$JAR" admin
# `new_item_defaults()`: six settings, one page. `expires_on` is today plus a year — 2027-06-15.
answer formNewDefaults GET "/new" 0 \
  'setting:default_quantity=3;setting:default_min_qty=2;setting:default_tags="garage, winter";setting:default_notes="From the shop";setting:default_purchase_today=true;setting:default_expiry_months=12' \
  "$JAR" admin

# --- the edit form: every field filled, and every field empty -------------------------------------
answer formEditFilled GET "/item/1/edit" 0 - "$JAR" admin
answer formEditNulls GET "/item/6/edit" 0 - "$JAR" admin
answer formEditCopied GET "/item/1/edit?copied=1" 0 - "$JAR" admin

# --- the refusals and the shells ------------------------------------------------------------------
# `edit()` returns `missing()`; it does not throw, so a fetch gets the page too (D446).
answer formEditMissing GET "/item/999999/edit" 0 - "$JAR" admin
answer formEditMissingJson GET "/item/999999/edit" 1 - "$JAR" admin
answer formNewHead HEAD /new 0 - "$JAR" admin
answer formEditHead HEAD "/item/1/edit" 0 - "$JAR" admin
# `viewer` may read and may not create: `/new` is `create`, not `view`.
answer formNewViewer GET /new 0 - "$VIEWER_JAR" viewer
# `maker` may create and may not edit: the same surface, the other permission, and a third shell.
answer formNewMaker GET /new 0 - "$MAKER_JAR" maker
answer formEditMaker GET "/item/1/edit" 0 - "$MAKER_JAR" maker
answer formNewSignedOut GET /new 0 - no-cookie anon

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

FIXTURE_NOTE="Raw answers of v3's item forms — \`GET|HEAD /new\` and \`GET|HEAD /item/{id}/edit\` — captured over HTTP from a migrated, seeded and signed-in SQLite install with \`APOTHEKE_CLOCK=2026-06-15 09:00:00\` and assets' mtimes pinned to 0. One item carries every field the form prints (two tags, a stored photo, a serial, a barcode, a purchase date, an expiry and a low-stock level); another carries none of them. One step stores six \`new_item_defaults()\` settings first, and the replay applies them in the same order. Normalised out of every body: a CSRF token (\`<csrf>\`, three sessions) and the version the footer prints (\`<version>\`)."
# The settings these two pages' bytes are a function of: the shell's four, the form's currency and the
# `MAX_FILE_SIZE` value, the calendar's zone, and the six `new_item_defaults()` keys the sequence moves.
SETTINGS="app_name,app_tagline,theme_default,accent,currency,date_format,time_format,timezone,expiry_soon_days,max_photos,max_upload_mb,undo_seconds,attach_types,attach_max_mb,attach_max_per_item,lend_due_days,page_size,default_quantity,default_min_qty,default_tags,default_notes,default_purchase_today,default_expiry_months"
FIXTURE_GENERATOR="v4/scripts/gen-item-form-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
FIXTURE_SESSIONS="admin,viewer,maker" \
  node "$ROOT/v4/scripts/gen-item-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
