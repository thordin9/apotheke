<?php

declare(strict_types=1);

/**
 * Dumps v3's `SettingsSchema` as JSON for the S2.1b fixture and the generated time-zone list.
 *
 * Reads the retired app's own class (`modules/Settings/SettingsSchema.php` at the cited commit) rather
 * than a transcription of it, so every string in `php-settings-schema.json` — 64 five-tuples, twelve
 * section blurbs, and each type's accepted value and refused sentence — is v3's answer to v3's code.
 *
 * Printed on stdout; `gen-settings-fixture.sh` adds provenance and writes the fixture.
 */

require dirname(__DIR__, 2) . "/vendor/autoload.php";

use Apotheke\Core\Exceptions\UserError;
use Apotheke\Settings\SettingsSchema;

$schema = new SettingsSchema();
$ref = new ReflectionClass(SettingsSchema::class);
$definitions = $ref->getReflectionConstant("DEFINITIONS")->getValue();
$sections = $ref->getReflectionConstant("SECTIONS")->getValue();

// Every type name in `DEFINITIONS`, in the order `validate()`'s match lists them.
$kinds = [];
foreach ($definitions as $def) {
    $kinds[$def[2]] ??= 0;
    $kinds[$def[2]]++;
}

/**
 * One accepted and one refused sample per type, each run through v3's `validate()`. The key is a real
 * key of that type, so the label in the sentence is a real label.
 */
$samples = [
    // type => [key, accepted raw, refused raw]
    "string" => ["app_name", "Apotheke Pharmacy", ""],
    "int" => ["autofill_timeout", "42", "1"],
    "bool" => ["auth_guest_disabled", "on", "maybe"],
    "enum" => ["theme_default", "dark", "purple"],
    "color" => ["accent", "#c8502d", "red"],
    "timezone" => ["timezone", "Europe/Athens", "Mars/Olympus"],
    "url" => ["autofill_url", "HTTP://Example.COM:8080/", "example.com"],
    "tags" => ["default_tags", "a, b; a ,#c", implode(",", array_map(static fn (int $i): string => "t$i", range(1, 21)))],
    "secret" => ["autofill_token", "tok_123", null],
    "internal" => ["auth_enabled", "1", "maybe"],
    "role" => ["auth_register_role", "viewer", "admin"],
    "af_model" => ["autofill_model", "qwen2.5-vl", str_repeat("x", 121)],
    "af_size" => ["autofill_image_size", "1024", "10"],
    "af_bytes" => ["autofill_max_image_bytes", "auto", "12"],
];

$out = [];
foreach ($samples as $type => [$key, $okRaw, $badRaw]) {
    if (($definitions[$key][2] ?? null) !== $type) {
        fwrite(STDERR, "sample key $key is not of type $type\n");
        exit(1);
    }
    $row = ["key" => $key, "type" => $type];
    try {
        $row["accepted"] = ["raw" => $okRaw, "value" => $schema->validate($key, $okRaw)];
    } catch (UserError $e) {
        fwrite(STDERR, "$type: accepted sample refused: " . $e->getMessage() . "\n");
        exit(1);
    }
    try {
        $schema->validate($key, $badRaw);
        fwrite(STDERR, "$type: refused sample accepted\n");
        exit(1);
    } catch (UserError $e) {
        $row["refused"] = ["raw" => $badRaw, "message" => $e->getMessage()];
    }
    $out[] = $row;
}

$tz = DateTimeZone::listIdentifiers();

$payload = [
    "php" => PHP_VERSION,
    "sections" => $sections,
    "constants" => [
        "accent_default" => SettingsSchema::ACCENT_DEFAULT,
        "money_formats" => SettingsSchema::MONEY_FORMATS,
        "date_formats" => SettingsSchema::DATE_FORMATS,
        "time_formats" => SettingsSchema::TIME_FORMATS,
        "sorts" => SettingsSchema::SORTS,
        "attach_type_sets" => SettingsSchema::ATTACH_TYPE_SETS,
        "autofill_side_min" => SettingsSchema::AUTOFILL_SIDE_MIN,
        "autofill_image_bytes_min" => SettingsSchema::AUTOFILL_IMAGE_BYTES_MIN,
        "autofill_image_bytes_max" => SettingsSchema::AUTOFILL_IMAGE_BYTES_MAX,
        "builtin_account_roles" => SettingsSchema::BUILTIN_ACCOUNT_ROLES,
    ],
    "definitions" => $definitions,
    "types" => $kinds,
    "samples" => $out,
    "timezones" => $tz,
];

echo json_encode($payload, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n";
