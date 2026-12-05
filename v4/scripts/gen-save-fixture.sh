#!/bin/bash
# The save fixture (plan §5 S2.2e-3, D460): what v3's `POST /save` answers and what it leaves behind,
# captured once and committed as test/fixtures/php-save.json.
#
#     v4/scripts/gen-save-fixture.sh          # regenerate test/fixtures/php-save.json
#     v4/scripts/gen-save-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b). The state this
# sequence needs — one item with every field the save reads and three photos, plus a role that may
# create but not edit or move — is `save-fixture-state.php` (this slice).
#
# The capture is a SEQUENCE and its order is load-bearing: every POST changes rows the next answer
# prints or compares (a create moves the next id; an edit that changes a field is what puts an undo
# token in an edit's `Location`; an edit that changes nothing is the case with no token). The replay
# sends the same requests in the same order against the fixture's own starting rows.
#
# The last section dumps the rows the sequence LEFT: locations, categories, items, tags, item tags,
# photos, the activity log and the undo tokens. That is how a divergence the HTTP answer cannot show
# — a photo v3 stores and v4 does not (D461) — stays visible in the fixture instead of hidden by it.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `gd` (the photo arm decodes with GD); `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-save.json"
PORT=${PORT:-8103}

SOURCES=(
  "modules/Catalog/Controllers/ItemController.php"
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Items/PhotoRepository.php"
  "modules/Catalog/Items/ItemInput.php"
  "modules/Catalog/Views/ItemView.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Catalog/Calendar.php"
  "modules/Catalog/ItemList.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/ItemHistory.php"
  "modules/Core/Security/PermissionGate.php"
  "modules/Activity/ActivityLogger.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Undo/UndoTokens.php"
  "modules/Media/ImageStore.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Viewer.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Core/Libraries/Version.php"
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
    echo "missing $OUT: run v4/scripts/gen-save-fixture.sh on a box with PHP 8.4 (intl, sqlite3, gd)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-save-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("gd") ? 0 : 1);' ||
  { echo "PHP needs intl, sqlite3 and gd" >&2; exit 1; }

DATA=$(mktemp -d)
SERVER_LOG="$DATA/server.log"
cleanup() { [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true; }
trap cleanup EXIT

find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA/data"
export DB_DRIVER=sqlite
export APP_PASSWORD=${APP_PASSWORD:-fixture-password}
# NOT `TZ=UTC`: the `timezone` setting is seeded from the process's zone (D451).
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export PAGE_SIZE=4
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

"$PHP" "$ROOT/v4/scripts/list-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/dataset.json" >/dev/null
# `viewer` is the account that may read and not create: its 403 is a filter's, not the handler's.
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-viewer.json" viewer-password >/dev/null
"$PHP" "$ROOT/v4/scripts/save-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/start.json" "$DATA/ids.sh" >/dev/null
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
STEWARD_JAR="$DATA/steward-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tform\tjson\tsetup\tjar\twho\tphoto`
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
sign_in "$MAKER_JAR" maker maker-password
sign_in "$STEWARD_JAR" steward steward-password

# The session token each shell prints, read from a page rather than typed.
page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
MAKER_CSRF=$(page_token "$MAKER_JAR" "$DATA/maker-page.html")
STEWARD_CSRF=$(page_token "$STEWARD_JAR" "$DATA/steward-page.html")
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] && [ -n "$MAKER_CSRF" ] && [ -n "$STEWARD_CSRF" ] ||
  { echo "no CSRF token on a shell page" >&2; exit 1; }

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# One captured answer. `form` is `&`-separated `name=value` pairs (urlencoded as sent), `csrf` is
# `admin`/`viewer`/`maker`/`0` to leave the token out, `photo` is `1` to post the image, and `json`
# adds the fetch arm's `Accept`.
answer() { # state method path form json setup jar csrf photo [curl args…]
  local state="$1" method="$2" path="$3" form="$4" json="$5" setup="$6" jar="$7" csrf="$8" photo="$9"
  shift 9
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
  else
    args+=(-b "apotheke_consent=v1")
  fi
  local token=""
  if [ "$csrf" != "0" ]; then
    case "$csrf" in
      viewer) token="$VIEWER_CSRF" ;;
      maker) token="$MAKER_CSRF" ;;
      steward) token="$STEWARD_CSRF" ;;
      *) token="$ADMIN_CSRF" ;;
    esac
  fi
  if [ "$photo" = "1" ]; then
    args+=(-F "csrf=$token")
    local pair
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] && args+=(-F "$pair")
    done < <(printf '%s' "$form" | tr '&' '\n')
    args+=(-F "photo=@$DATA/posted.jpg;type=image/jpeg")
  elif [ "$form" != "-" ]; then
    if [ -n "$token" ]; then
      args+=(--data-urlencode "csrf=$token")
    fi
    local pair
    # `|| [ -n "$pair" ]`: `read` returns 1 at EOF and `printf` leaves the last field without a
    # trailing newline, so without the second test the LAST field of every form is silently dropped.
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] && args+=(--data-urlencode "$pair")
    done < <(printf '%s' "$form" | tr '&' '\n')
  elif [ -n "$token" ]; then
    args+=(--data-urlencode "csrf=$token")
  fi
  if [ "$json" = "1" ]; then
    args+=(-H "Accept: application/json")
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  curl "${args[@]}" "$@" "$BASE$path"
  local who=anon
  if [ "$jar" = "$JAR" ]; then who=admin; elif [ "$jar" = "$VIEWER_JAR" ]; then who=viewer; elif [ "$jar" = "$MAKER_JAR" ]; then who=maker; elif [ "$jar" = "$STEWARD_JAR" ]; then who=steward; fi
  step "$state" "$method" "$path" "$form" "$json" "$setup" "$who" "$csrf" "$photo"
}

# --- creates --------------------------------------------------------------------------------------
# The ordinary save: 303 to the new item's list row.
answer saveCreate POST /save \
  "id=0&name=New lamp&location_id=$GARAGE&category_id=$TOOLS&quantity=2&min_qty=&notes=&tags=light&value=12.50&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
# "Save & new": back to a form carrying the picks it just made.
answer saveCreateAnother POST /save \
  "id=0&name=Second lamp&location_id=$GARAGE&category_id=$TOOLS&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=another" \
  0 - "$JAR" admin 0
# "Save & new" with one pick made and the other left empty: `array_filter()` drops the NULL, so the
# query carries only the one that is there. This is the answer the plant that keeps the nulls fails.
answer saveCreateAnotherOne POST /save \
  "id=0&name=Third lamp&location_id=$GARAGE&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=another" \
  0 - "$JAR" admin 0
# A location typed into the form: the entry and the item are one unit of work.
answer saveCreateInline POST /save \
  "id=0&name=Attic thing&location_id=__new&new_location=Attic loft&category_id=&new_category=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
# `ItemInput::money()` reads "12,5" as 1250 cents: a comma is a DECIMAL separator here, not a group.
answer saveValueComma POST /save \
  "id=0&name=Comma price&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=12,5&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
# The fetch arm: the same redirect, as JSON.
answer saveCreateJson POST /save \
  "id=0&name=Json thing&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  1 - "$JAR" admin 0

# --- edits ----------------------------------------------------------------------------------------
# A field that changed (the quantity): the redirect carries the undo token.
answer saveEditChange POST /save \
  "id=1&name=Hammer&location_id=$SHELF&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&after=view" \
  0 - "$JAR" admin 0
# Nothing changed: the same request again, and no token (v3 compares the stripped snapshots).
answer saveEditSame POST /save \
  "id=1&name=Hammer&location_id=$SHELF&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&after=view" \
  0 - "$JAR" admin 0
# POST /save is `create` for a NEW item and `edit` for an existing one (`RoutePermission::need()`):
# a maker, who has create and not edit, is refused here by the FILTER.
answer saveMakerEdits POST /save \
  "id=1&name=Hammer (maker)&location_id=$SHELF&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&after=view" \
  0 - "$MAKER_JAR" maker 0
# Moving an existing item needs "move"; the steward may edit and not move, so the HANDLER refuses.
answer saveEditMoveDenied POST /save \
  "id=1&name=Hammer&location_id=$GARAGE&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&after=view" \
  0 - "$STEWARD_JAR" steward 0
# The same role, not moving: allowed, and the edit's token comes with it.
answer saveStewardEdits POST /save \
  "id=1&name=Hammer (steward)&location_id=$SHELF&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&after=view" \
  0 - "$STEWARD_JAR" steward 0
# `remove_image`: the cover row goes, the rest renumber and `items.image` mirrors the new cover.
answer saveEditRemoveImage POST /save \
  "id=1&name=Hammer (steward)&location_id=$SHELF&category_id=$TOOLS&quantity=3&min_qty=2&notes=Claw hammer, wooden handle.&tags=winter, Tools&value=19.99&purchase_date=2025-11-30&expires_on=2027-03-31&serial=SN-0042&barcode=4006381333931&remove_image=1&after=view" \
  0 - "$JAR" admin 0

# --- the refusals the early checks answer (422, the form again) ------------------------------------
answer saveNoName POST /save \
  "id=0&name=&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
answer saveLongName POST /save \
  "id=0&name=$(printf 'x%.0s' $(seq 1 201))&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
answer saveBadQuantity POST /save \
  "id=0&name=Too many&location_id=&category_id=&quantity=1000001&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
answer saveNewNoName POST /save \
  "id=0&name=Nameless place&location_id=__new&new_location=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
answer saveVanishedLocation POST /save \
  "id=0&name=Gone place&location_id=999999&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
# The JSON arm of a refusal: the same 422, `{ok:false,error}`.
answer saveNoNameJson POST /save \
  "id=0&name=&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  1 - "$JAR" admin 0

# --- the thrown 404, both arms; and the filters' own refusals --------------------------------------
answer saveMissingPage POST /save \
  "id=999999&name=Ghost&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 0
answer saveMissingJson POST /save \
  "id=999999&name=Ghost&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  1 - "$JAR" admin 0
answer saveNoCsrf POST /save \
  "id=0&name=No token&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" 0 0
# `viewer` may read and may not create.
answer saveViewer POST /save \
  "id=0&name=Viewer thing&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$VIEWER_JAR" viewer 0
answer saveSignedOut POST /save \
  "id=0&name=Anon thing&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - - 0 0

# --- the photo, LAST on purpose -------------------------------------------------------------------
# A posted photo: v3 decodes and stores it, and v4 stores nothing (D461's named divergence). The step
# is the last write of the sequence for that reason and no other: v3's item here is id 12, which v4
# never creates, so every id before it is still the same on both sides and the answers above stay
# byte-comparable.
answer saveCreatePhoto POST /save \
  "id=0&name=Photographed thing&location_id=$GARAGE&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" \
  0 - "$JAR" admin 1

# --- the rows the sequence LEFT -------------------------------------------------------------------
"$PHP" -r '$db = new SQLite3($argv[1]);
  $out = [];
  foreach ([
      "locations" => "SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id",
      "categories" => "SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id",
      "items" => "SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, notes, image,
          serial, barcode, updated_at FROM items ORDER BY id",
      "tags" => "SELECT id, name, name_key, sort_key FROM tags ORDER BY id",
      "item_tags" => "SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id",
      "item_photos" => "SELECT id, item_id, file, position FROM item_photos ORDER BY id",
      "activity" => "SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id",
      "undo_tokens" => "SELECT token, action, label, payload, files, created_at, expires_at FROM undo_tokens ORDER BY token",
    ] as $k => $sql) {
    $q = $db->query($sql); $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $rows[] = $r; }
    $out[$k] = $rows;
  }
  file_put_contents($argv[2], json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
  echo "final: " . count($out["items"]) . " items, " . count($out["locations"]) . " locations, "
    . count($out["activity"]) . " activity rows, " . count($out["undo_tokens"]) . " undo tokens\n";' \
  "$DATA_DIR/catalog.sqlite" "$DATA/final.json"

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

FIXTURE_NOTE="Raw answers of v3's \`POST /save\` and the rows the sequence leaves, captured over HTTP from a migrated, seeded and signed-in SQLite install with \`APOTHEKE_CLOCK=2026-06-15 09:00:00\` and assets' mtimes pinned to 0. The catalog is \`CatalogTest::seed()\`'s six items; item 1 carries every field the save reads and three photos. The sequence creates six items (one with a typed-in location, one with a posted photo, one with a comma decimal), edits item 1 five ways (a changed field, an unchanged one, a maker refused by the route's own edit rule, a move refused for a steward who may edit but not move, a remove_image), and answers every refusal. The end state — locations, categories, items, tags, item tags, photos, activity and undo tokens — is recorded so a divergence the HTTP answer cannot show stays visible. Normalised out of every body: a CSRF token (\`<csrf>\`, four sessions) and the version the footer prints (\`<version>\`); in the end state, the random token and the stored photo's file name."
SETTINGS="app_name,app_tagline,theme_default,accent,currency,currency_position,date_format,time_format,timezone,expiry_soon_days,max_photos,max_upload_mb,undo_seconds,attach_types,attach_max_mb,attach_max_per_item,lend_due_days,page_size"
FIXTURE_GENERATOR="v4/scripts/gen-save-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
  node "$ROOT/v4/scripts/gen-save-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
