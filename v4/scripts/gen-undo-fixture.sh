#!/bin/bash
# The undo fixture (plan §5 S2.2e-4, D473): what v3 answers for a delete, the undo bar and the undo,
# and what the sequence leaves behind — captured once and committed as test/fixtures/php-undo.json.
#
#     v4/scripts/gen-undo-fixture.sh          # regenerate test/fixtures/php-undo.json
#     v4/scripts/gen-undo-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b). The state this
# sequence needs — photos, an attachment, the SERVED COPIES behind them, and two roles the delete and
# the undo are refused for — is `undo-fixture-state.php` (this slice).
#
# The capture is a SEQUENCE and its order is load-bearing:
#
#   * a delete mints a token and answers a `Location` that carries it; the page that SHOWS the bar is
#     a later request (D470's rule: never the page that minted the token), and the undo is later again;
#   * a token that was used answers 410 for ever after, so the two 410s come after the undo;
#   * `undo_seconds = 0` is switched on for the last deletes, which is the only way to reach
#     `$keepFiles = false` — and the served copy's 404 after it is how that is observed.
#
# A token is 32 random hex, so every answer that carries one is normalised to `<token>` and the step
# that USES it names the answer it came from (`tokenFrom`); the replay reads its own token instead.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `gd`; `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-undo.json"
PORT=${PORT:-8105}

SOURCES=(
  "modules/Catalog/Controllers/ItemController.php"
  "modules/Catalog/Controllers/CatalogController.php"
  "modules/Catalog/Items/ItemRepository.php"
  "modules/Catalog/Items/UndoApply.php"
  "modules/Catalog/Items/PhotoRepository.php"
  "modules/Catalog/Views/ItemView.php"
  "modules/Catalog/Views/ListView.php"
  "modules/Catalog/Calendar.php"
  "modules/Catalog/ItemList.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Http/ErrorPage.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/ItemHistory.php"
  "modules/Core/Security/PermissionGate.php"
  "modules/Activity/ActivityLog.php"
  "modules/Activity/ActivityLogger.php"
  "modules/Activity/Views/ActivityView.php"
  "modules/Taxonomy/Kind.php"
  "modules/Taxonomy/LocationTree.php"
  "modules/Taxonomy/TagRepository.php"
  "modules/Taxonomy/TaxonomyRepository.php"
  "modules/Undo/UndoTokens.php"
  "modules/Media/ImageStore.php"
  "modules/Media/Storage/ServedImageWriter.php"
  "modules/Media/Controllers/MediaController.php"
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
    echo "missing $OUT: run v4/scripts/gen-undo-fixture.sh on a box with PHP 8.4 (intl, sqlite3, gd)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-undo-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("gd") ? 0 : 1);' ||
  { echo "PHP needs intl, sqlite3 and gd" >&2; exit 1; }

DATA=${FIXTURE_DATA_DIR:-$(mktemp -d)}
mkdir -p "$DATA"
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
# `viewer` may read and nothing else; its 403 is a filter's, not the handler's.
"$PHP" "$ROOT/v4/scripts/filters-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/state-viewer.json" viewer-password >/dev/null
"$PHP" "$ROOT/v4/scripts/undo-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/start.json" "$DATA/ids.sh" "$DATA_DIR" "$DATA_DIR" >/dev/null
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
UNDOER_JAR="$DATA/undoer-jar"
: > "$DATA/steps.jsonl"
: > "$DATA/tokens.txt"

# `state\\tmethod\\tpath\\tform\\tjson\\tsetup\\tjar\\twho\\tcsrf\\ttokenFrom`
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" "${10:-}" >> "$DATA/steps.jsonl"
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
sign_in "$UNDOER_JAR" undoer undoer-password

page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
MAKER_CSRF=$(page_token "$MAKER_JAR" "$DATA/maker-page.html")
UNDOER_CSRF=$(page_token "$UNDOER_JAR" "$DATA/undoer-page.html")
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] && [ -n "$MAKER_CSRF" ] && [ -n "$UNDOER_CSRF" ] ||
  { echo "no CSRF token on a shell page" >&2; exit 1; }
printf '%s' "$ADMIN_CSRF" > "$DATA/csrf-admin.txt"
printf '%s' "$VIEWER_CSRF" > "$DATA/csrf-viewer.txt"
printf '%s' "$MAKER_CSRF" > "$DATA/csrf-maker.txt"
printf '%s' "$UNDOER_CSRF" > "$DATA/csrf-undoer.txt"

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# One captured answer. `form` is `&`-separated `name=value` pairs, `json` adds the fetch arm's
# `Accept`, `setup` is `-` or `setting:<name>=<value>`, `csrf` is `0` to leave the token out, and
# `tokenFrom` names the earlier answer whose token this request's path or form uses (recorded
# literally here, normalised to `<token>` by the writer).
answer() { # state method path form json setup jar csrf tokenFrom
  local state="$1" method="$2" path="$3" form="$4" json="$5" setup="$6" jar="$7" csrf="$8" tokenFrom="$9"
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
      admin) token="$ADMIN_CSRF" ;;
      viewer) token="$VIEWER_CSRF" ;;
      maker) token="$MAKER_CSRF" ;;
      undoer) token="$UNDOER_CSRF" ;;
      *) echo "unknown csrf: $csrf" >&2; exit 1 ;;
    esac
  fi
  if [ "$form" != "-" ]; then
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
  curl "${args[@]}" "$BASE$path"
  # The token this answer minted, so the writer can normalise it and the replay can find its own.
  sed -n 's/.*undo=\([a-f0-9]\{32\}\).*/\1/p' "$DATA/$state.headers" | head -1 >> "$DATA/tokens.txt"
  local who=anon
  if [ "$jar" = "$JAR" ]; then who=admin; elif [ "$jar" = "$VIEWER_JAR" ]; then who=viewer; elif [ "$jar" = "$MAKER_JAR" ]; then who=maker; elif [ "$jar" = "$UNDOER_JAR" ]; then who=undoer; fi
  step "$state" "$method" "$path" "$form" "$json" "$setup" "$who" "$csrf" "$tokenFrom"
}

# --- the delete that keeps its files, and the page that shows the bar ------------------------------
answer mediaBefore GET "/media/full/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg" - 0 - "$JAR" admin -
answer delete POST "/item/$HAMMER/delete" - 0 - "$JAR" admin -
answer mediaKept GET "/media/full/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg" - 0 - "$JAR" admin -
TOKEN_DELETE=$(sed -n 's/.*undo=\([a-f0-9]\{32\}\).*/\1/p' "$DATA/delete.headers" | head -1)
[ -n "$TOKEN_DELETE" ] || { echo "no undo token in the delete's Location: see $DATA/delete.headers" >&2; exit 1; }
# D470: a page OTHER than the one that minted the token shows the bar. Both are captured.
answer barList GET "/?deleted=1&undo=$TOKEN_DELETE" - 0 - "$JAR" admin delete
answer barItem GET "/item/$APPLE?undo=$TOKEN_DELETE" - 0 - "$JAR" admin delete
answer undoDelete POST "/undo" "token=$TOKEN_DELETE" 0 - "$JAR" admin delete
answer itemRestored GET "/item/$HAMMER?undone=1" - 0 - "$JAR" admin -
answer undoAgain POST "/undo" "token=$TOKEN_DELETE" 0 - "$JAR" admin delete
answer undoAgainJson POST "/undo" "token=$TOKEN_DELETE" 1 - "$JAR" admin delete
answer barGone GET "/?undone=0&undo=$TOKEN_DELETE" - 0 - "$JAR" admin delete

# --- the fetch arm: delete and undo as JSON -------------------------------------------------------
answer deleteJson POST "/item/$APPLE/delete" - 1 - "$JAR" admin -
TOKENS_JSON=$(grep -o '[a-f0-9]\{32\}' "$DATA/deleteJson.body" | head -1)
[ -n "$TOKENS_JSON" ] || { echo "no undo token in the JSON delete: see $DATA/deleteJson.body" >&2; exit 1; }
# The JSON arm's token is in the body, not a `Location`: the normaliser needs it too.
printf '%s\n' "$TOKENS_JSON" >> "$DATA/tokens.txt"
# The category is deleted while the item is away: the undo must put the item back WITHOUT it
# (`$ok()` `:68`), not with an id that no longer names a row.
answer categoryUnassign POST "/categories/$FOOD/delete" "action=unassign" 0 - "$JAR" admin -
answer undoDeleteJson POST "/undo" "token=$TOKENS_JSON" 1 - "$JAR" admin deleteJson

# --- an edit's token, put back ---------------------------------------------------------------------
answer edit POST "/save" "id=$NOTEBOOK&name=Notebook&location_id=&category_id=&quantity=4&min_qty=&notes=A5 dotted&tags=&value=&purchase_date=&expires_on=2027-01-01&serial=&barcode=&after=view" 0 - "$JAR" admin -
TOKEN_EDIT=$(sed -n 's/.*undo=\([a-f0-9]\{32\}\).*/\1/p' "$DATA/edit.headers" | head -1)
[ -n "$TOKEN_EDIT" ] || { echo "no undo token in the edit's Location: see $DATA/edit.headers" >&2; exit 1; }
answer undoEdit POST "/undo" "token=$TOKEN_EDIT" 0 - "$JAR" admin edit
answer itemAfterUndoEdit GET "/item/$NOTEBOOK?undone=1" - 0 - "$JAR" admin -

# --- undo OFF: the same delete, and the served copy is gone ----------------------------------------
answer mediaBeforeOff GET "/media/full/e5f60718293a4b5c6d7e8f9012345678.jpg" - 0 - "$JAR" admin -
answer deleteNoUndo POST "/item/$MILK/delete" - 0 "setting:undo_seconds=0" "$JAR" admin -
answer mediaGone GET "/media/full/e5f60718293a4b5c6d7e8f9012345678.jpg" - 0 - "$JAR" admin -

# --- a token that carries a `back`, and one whose `back` is not a path ---------------------------------
answer undoBack POST "/undo" "token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" 0 - "$JAR" admin -
answer undoBackRejected POST "/undo" "token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" 0 - "$JAR" admin -

# --- the refusals ----------------------------------------------------------------------------------
answer deleteMissing POST "/item/999999/delete" - 0 - "$JAR" admin -
answer deleteMissingJson POST "/item/999999/delete" - 1 - "$JAR" admin -
answer undoMissing POST "/undo" "token=ffffffffffffffffffffffffffffffff" 0 - "$JAR" admin -
answer undoMissingJson POST "/undo" "token=ffffffffffffffffffffffffffffffff" 1 - "$JAR" admin -
answer deleteNoCsrf POST "/item/$APPLE/delete" - 0 - "$JAR" 0 -
answer undoNoCsrf POST "/undo" "token=$TOKEN_DELETE" 0 - "$JAR" 0 -
answer deleteNoPerm POST "/item/$APPLE/delete" - 0 - "$MAKER_JAR" maker -
answer undoNoEdit POST "/undo" "token=$TOKEN_DELETE" 0 - "$MAKER_JAR" maker -
# The undoer may edit and may not delete: the same account is refused the delete (403) and allowed
# the undo, which is why the undo it sends uses a token minted for it here.
answer deleteNoDelete POST "/item/$APPLE/delete" - 0 - "$UNDOER_JAR" undoer -
answer deleteForUndoer POST "/item/$SAW/delete" - 0 "setting:undo_seconds=30" "$JAR" admin -
TOKEN_UNDOER=$(sed -n 's/.*undo=\([a-f0-9]\{32\}\).*/\1/p' "$DATA/deleteForUndoer.headers" | head -1)
[ -n "$TOKEN_UNDOER" ] || { echo "no undo token for the undoer: see $DATA/deleteForUndoer.headers" >&2; exit 1; }
answer undoAllowed POST "/undo" "token=$TOKEN_UNDOER" 0 - "$UNDOER_JAR" undoer deleteForUndoer
answer deleteAnon POST "/item/$APPLE/delete" - 0 - - 0 -
answer undoAnon POST "/undo" "token=$TOKEN_DELETE" 0 - - 0 -
# D464: `id[]=1` is a one-member array to PHP, so `/save` needs `edit` and a create-only role is
# refused by the FILTER (403), not by the form check (422).
answer saveIdArray POST "/save" "id[]=1&name=Hammer&location_id=&category_id=&quantity=1&min_qty=&notes=&tags=&value=&purchase_date=&expires_on=&serial=&barcode=&after=view" 0 - "$MAKER_JAR" maker -

# --- the rows the sequence LEFT --------------------------------------------------------------------
"$PHP" -r '$db = new SQLite3($argv[1]);
  $out = [];
  foreach ([
      "locations" => "SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id",
      "categories" => "SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id",
      "items" => "SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, notes, image,
          serial, barcode, updated_at FROM items ORDER BY id",
      "tags" => "SELECT id, name, name_key, sort_key FROM tags ORDER BY id",
      "item_tags" => "SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id",
      "item_photos" => "SELECT id, item_id, file, position, created_at FROM item_photos ORDER BY id",
      "item_attachments" => "SELECT id, item_id, file, name, mime, size, created_at FROM item_attachments ORDER BY id",
      "activity" => "SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id",
      "undo_tokens" => "SELECT token, action, label, payload, files, created_at, expires_at FROM undo_tokens ORDER BY created_at, token",
    ] as $k => $sql) {
    $q = $db->query($sql); $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $rows[] = $r; }
    $out[$k] = $rows;
  }
  file_put_contents($argv[2], json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
  echo "final: " . count($out["items"]) . " items, " . count($out["item_photos"]) . " photos, "
    . count($out["activity"]) . " activity rows, " . count($out["undo_tokens"]) . " undo tokens\n";' \
  "$DATA_DIR/catalog.sqlite" "$DATA/final.json"

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

FIXTURE_NOTE="Raw answers of v3's \`POST /item/{id}/delete\`, \`POST /undo\` and the pages that print the undo bar, plus the rows the sequence leaves, captured over HTTP from a migrated, seeded and signed-in SQLite install with \`APOTHEKE_CLOCK=2026-06-15 09:00:00\` and assets' mtimes pinned to 0. The catalog is \`CatalogTest::seed()\`'s six items; item 1 carries three photos and an attachment, item 2 one photo, item 5 one photo. The sequence deletes item 1 with undo on (its files kept), shows the bar on the list and on another item's page, undoes it, and answers the used token at 410 twice; deletes item 2 and undoes it through the fetch arms; edits item 6 and undoes the edit; deletes item 5 with \`undo_seconds = 0\`, where the served copy is removed; and answers every refusal (404 on both arms, a token that never existed, 419, 403 without \`delete\`, 403 without \`edit\`, signed out). The end state — locations, categories, items, tags, item tags, photos, attachments, activity and undo tokens — is recorded so a divergence the HTTP answer cannot show stays visible. Normalised out of every body: a CSRF token (\`<csrf>\`, four sessions), the version the footer prints (\`<version>\`) and an undo token (\`<token>\`); in the end state, the token only."

SETTINGS="app_name,app_tagline,theme_default,accent,currency,currency_position,date_format,time_format,timezone,expiry_soon_days,max_photos,max_upload_mb,undo_seconds,attach_types,attach_max_mb,attach_max_per_item,lend_due_days,page_size"
FIXTURE_GENERATOR="v4/scripts/gen-undo-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
  node "$ROOT/v4/scripts/gen-undo-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
