#!/bin/bash
# The settings-schema fixture (plan §5 Phase 2 S2.1b, D290): v3's own `SettingsSchema` answers, dumped
# from the retired app's class rather than transcribed.
#
#     v4/scripts/gen-settings-fixture.sh          # regenerate test/fixtures/php-settings-schema.json
#     v4/scripts/gen-settings-fixture.sh --check  # hash + list check only (no PHP; what CI runs)
#
# What it holds, and why each part is an oracle rather than a convenience:
#   * `definitions` — all 64 five-tuples `[section, label, type, default, help, options]`, verbatim.
#     `src/settings/definitions.ts` is a transcription of this table; `test/settings/schema.spec.ts`
#     compares all six fields of every key, so a typo in the table fails a test.
#   * `sections` — the twelve `[label, blurb, icon]` rows, in order.
#   * `constants` — `ACCENT_DEFAULT`, the four enum maps, the three autofill bounds, the builtin roles.
#   * `samples` — for each of the **fourteen** types, a real key of that type with one accepted raw
#     value (and v3's typed answer for it) and one refused raw value with v3's sentence. Fourteen, not
#     twelve: `definitions` uses string, url, color, enum, internal, timezone, int, bool, tags,
#     af_model, af_size, af_bytes, secret and role.
#   * `timezones` — `DateTimeZone::listIdentifiers(DateTimeZone::ALL)` on this PHP. `src/settings/timezones.ts`
#     ships this list as data (D290) and `check-settings-fixture.mjs` compares the two without PHP.
#
# Requirements: PHP 8.4 CLI (the runtime v3 uses) with the app's `vendor/` present. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-settings-schema.json"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-settings-fixture.mjs" "$OUT_JSON"
fi

command -v "$PHP" >/dev/null || { echo "missing $PHP" >&2; exit 1; }

SOURCES=(
  "modules/Settings/SettingsSchema.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Exceptions/UserError.php"
)

DUMP=$("$PHP" "$ROOT/v4/scripts/settings-schema-dump.php")

SOURCES_JSON="{"
first=1
for file in "${SOURCES[@]}"; do
  hash=$(sha256sum "$ROOT/$file" | cut -d' ' -f1)
  [ $first -eq 1 ] || SOURCES_JSON+=","
  SOURCES_JSON+="\"$file\": \"$hash\""
  first=0
done
SOURCES_JSON+="}"

DUMP="$DUMP" SOURCES_JSON="$SOURCES_JSON" OUT_JSON="$OUT_JSON" "$PHP" -r '
$dump = json_decode(getenv("DUMP"), true, 512, JSON_THROW_ON_ERROR);
$fixture = [
    "generatedBy" => "v4/scripts/gen-settings-fixture.sh",
    "php" => $dump["php"],
    "note" => "v3\u{2019}s own `SettingsSchema` answers, dumped from `modules/Settings/SettingsSchema.php` at the commit in the plan, not transcribed: `definitions` is the 64-key table `src/settings/definitions.ts` transcribes, `samples` is one accepted and one refused raw value per type run through v3\u{2019}s `validate()` with its sentences, and `timezones` is `DateTimeZone::listIdentifiers()`. The fourteen types are the ones `DEFINITIONS` uses; the plan\u{2019}s \u{201C}twelve\u{201D} is a miscount.",
    "sources" => json_decode(getenv("SOURCES_JSON"), true, 512, JSON_THROW_ON_ERROR),
    "sections" => $dump["sections"],
    "constants" => $dump["constants"],
    "types" => $dump["types"],
    "definitions" => $dump["definitions"],
    "samples" => $dump["samples"],
    "timezones" => $dump["timezones"],
];
file_put_contents(getenv("OUT_JSON"), json_encode($fixture, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo "wrote ", getenv("OUT_JSON"), " (", count($fixture["definitions"]), " keys, ", count($fixture["samples"]), " type samples, ", count($fixture["timezones"]), " time zones)\n";
'

node "$ROOT/v4/scripts/check-settings-fixture.mjs" "$OUT_JSON"
