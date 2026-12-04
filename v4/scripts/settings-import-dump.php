<?php

declare(strict_types=1);

/**
 * Dumps v3's `SettingsService` answers for `export()` and `import()` as JSON, for the S2.1c fixture
 * (plan §5 Phase 2 S2.1c, D297-D302).
 *
 * Reads the retired app's own class rather than a transcription of it: the export is whatever v3's
 * `export()` answers over a seeded database, and every import answer — `applied`, `errors`, `ignored`,
 * `token_cleared` and the rows left behind — is v3's own. Nothing here restates a rule in PHP; the
 * cases only choose inputs.
 *
 * Two things this driver deliberately does *not* do:
 *   * it never boots CodeIgniter's application. `SettingsRepository` needs a `BaseConnection` and
 *     nothing else, so the connection is built directly over a temp SQLite file with the `settings`
 *     table's own DDL (`migrations/0013_settings.php`);
 *   * it never asks for a hosted install. `HostedLimits::off()` is the default, which is the state
 *     v4 carries (D298).
 *
 * Printed on stdout; `gen-settings-import-fixture.sh` adds provenance and writes the fixture.
 */

$root = dirname(__DIR__, 2);

// CodeIgniter's Event class reads APPPATH, so the constants the front controller defines are defined
// here too. Nothing else of the framework's boot is needed.
define('ROOTPATH', $root . '/');
define('APPPATH', $root . '/app/');
define('SYSTEMPATH', $root . '/vendor/codeigniter4/framework/system/');
define('WRITEPATH', $root . '/writable/');
define('FCPATH', $root . '/public/');
define('ENVIRONMENT', 'testing');

require $root . '/vendor/autoload.php';
// CI4 global helpers (config(), which the Query Builder reads); Boot loads them in an app.
require $root . '/vendor/codeigniter4/framework/system/Common.php';

use Apotheke\Core\Exceptions\UserError;
use Apotheke\Core\Libraries\Clock;
use Apotheke\Core\Security\ActorGate;
use Apotheke\Core\Security\SecretBox;
use Apotheke\Core\Storage\LocalStorage;
use Apotheke\Settings\LocalBrandStore;
use Apotheke\Settings\SettingsRepository;
use Apotheke\Settings\SettingsSchema;
use Apotheke\Settings\SettingsService;
use CodeIgniter\Database\SQLite3\Connection as SqliteConnection;

const AT = '2026-01-01 00:00:00';
const NOW = '2026-01-02 10:00:00';
const JSON_FLAGS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES;

// A fixed clock and no at-rest key: two runs of this script produce byte-identical output.
foreach (['APP_KEY', 'APP_KEY_FILE', 'APOTHEKE_SODIUM', 'APOTHEKE_HOSTED', 'APOTHEKE_INSTALLATION'] as $name) {
    putenv($name);
}
putenv('APOTHEKE_CLOCK=' . NOW);

$schema = new SettingsSchema();
$ref = new ReflectionClass(SettingsSchema::class);
$definitions = $ref->getReflectionConstant('DEFINITIONS')->getValue();

/** The scratch directory this run writes its databases and brand store into. */
$scratch = sys_get_temp_dir() . '/apotheke-settings-import-' . bin2hex(random_bytes(6));
mkdir($scratch, 0o775, true);

/** A fresh database holding only the `settings` table's own DDL (`migrations/0013_settings.php`). */
$fresh = static function (string $name) use ($scratch): SettingsRepository {
    $connection = new SqliteConnection([
        'database' => $scratch . '/' . $name . '.sqlite',
        'DBDriver' => 'SQLite3',
        'DBPrefix' => '',
        'pConnect' => false,
        'DBDebug' => false,
        'foreignKeys' => true,
        'busyTimeout' => 5000,
    ]);
    $connection->initialize();
    $connection->query('CREATE TABLE settings (name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');

    return new SettingsRepository($connection);
};

/** v3's web actor, reduced to the one question SEC-M1 asks. */
$gate = static fn (bool $admin): ActorGate => new class ($admin) implements ActorGate {
    public function __construct(private readonly bool $admin)
    {
    }

    public function isAdmin(): bool
    {
        return $this->admin;
    }
};

/** name => stored text, for a typed row map, in the order `store()` would write it. */
$encode = static function (array $rows): array {
    $out = [];
    foreach ($rows as $name => $value) {
        $out[(string) $name] = (string) json_encode($value, JSON_FLAGS);
    }

    return $out;
};

/** The rows as the table holds them, name => stored text, sorted so a diff reads straight down. */
$rowsOf = static function (SettingsRepository $repository): array {
    $out = [];
    foreach ($repository->rows(true) as $name => $value) {
        $out[(string) $name] = (string) $value;
    }
    ksort($out, SORT_STRING);

    return $out;
};

/**
 * A service over a fresh database seeded with `$rows`, and the repository it reads and writes, so the
 * caller can compare the rows before and after.
 *
 * @param array<string,mixed> $rows
 * @return array{0:SettingsService,1:SettingsRepository}
 */
$service = static function (string $name, array $rows, bool $admin) use ($fresh, $scratch, $encode, $gate): array {
    $repository = $fresh($name);
    if ($rows !== []) {
        $repository->replace($encode($rows), AT);
    }
    $log = static function (string $message): void {
    };

    return [
        new SettingsService(
            $repository,
            new SettingsSchema(),
            new LocalBrandStore(new LocalStorage($scratch . '/brand-' . $name)),
            new Clock(),
            [],
            $log,
            $gate($admin),
            SecretBox::fromEnvironment(getenv(), SettingsService::backupRoots([]), $log),
        ),
        $repository,
    ];
};

// ---------------------------------------------------------------------------------------------
// A value of every type, chosen so that `validate()` accepts it with no per-key table: the type
// decides, and an enum takes its first option.
// ---------------------------------------------------------------------------------------------

/** @param array{0:string,1:string,2:string,3:mixed,4:string,5:array<string,mixed>} $def */
$rawFor = static function (string $key, array $def): string|bool {
    $options = $def[5];
    if ($key === 'logo') {
        return 'png';
    }

    return match ($def[2]) {
        'string' => 'A',
        'url' => 'http://192.0.2.10:8080',
        'color' => '#123456',
        'enum' => (string) array_key_first($options['options']),
        'int' => (string) max((int) ($options['min'] ?? 1), min((int) ($options['max'] ?? 500), 42)),
        'timezone' => 'Europe/Athens',
        'bool' => true,
        'internal' => '1',
        'secret' => 'tok_fixture',
        'role' => 'viewer',
        'af_model' => 'qwen2.5-vl',
        'af_size' => (string) SettingsSchema::AUTOFILL_SIDE_MIN,
        'af_bytes' => 'auto',
        'tags' => 'alpha, beta',
        default => throw new RuntimeException('No sample for type ' . $def[2]),
    };
};

// ---------------------------------------------------------------------------------------------
// Export. Every one of the 64 keys is stored, so no value in the answer comes from this box's
// configuration; the two secret rows are stored as secrets so the export has something to omit.
// ---------------------------------------------------------------------------------------------

$exportRows = [];
foreach ($definitions as $key => $def) {
    $exportRows[$key] = $key === 'autofill_token' ? 'tok_stored_fixture'
        : ($key === 'password_hash' ? 'hash-stored-fixture' : $schema->validate($key, $rawFor($key, $def)));
}
[$exportService, $exportRepository] = $service('export', $exportRows, true);
$export = $exportService->export();

// A second export state: two invalid stored rows, so the answer has to be their defaults. Both keys
// have a literal default (`auto`, `8`), never a `cfg:` one, so the answer does not depend on a
// configuration this driver never loads.
$invalidRepository = $fresh('export-invalid');
$invalidRepository->replace(['theme_default' => '"purple"', 'recent_limit' => '"abc"'], AT);
$invalidLog = static function (string $message): void {
};
$invalidService = new SettingsService(
    $invalidRepository,
    new SettingsSchema(),
    new LocalBrandStore(new LocalStorage($scratch . '/brand-export-invalid')),
    new Clock(),
    [],
    $invalidLog,
    $gate(true),
    SecretBox::fromEnvironment(getenv(), SettingsService::backupRoots([]), $invalidLog),
);
$invalidExport = $invalidService->export();

// ---------------------------------------------------------------------------------------------
// Import: one fresh database per case, so no case can lean on another's writes.
// ---------------------------------------------------------------------------------------------

/** @var list<array{name:string,covers:string,input:string,actor:string,rows:array<string,mixed>}> */
$cases = [
    [
        'name' => 'a foreign format is refused',
        'covers' => 'v3: "That is not an Apotheke settings file."',
        'input' => '{"format":"something-else","version":1,"settings":{}}',
        'actor' => 'admin',
        'rows' => [],
    ],
    [
        'name' => 'a file with no format is refused',
        'covers' => 'the same sentence, because the missing format reads as ""',
        'input' => '{"settings":{"app_name":"X"}}',
        'actor' => 'admin',
        'rows' => [],
    ],
    [
        'name' => 'a settings member that is not an object is refused',
        'covers' => 'the same sentence',
        'input' => '{"format":"apotheke-settings","version":1,"settings":"nope"}',
        'actor' => 'admin',
        'rows' => [],
    ],
    [
        'name' => 'a settings member that is a list is walked as indices',
        'covers' => 'PHP decodes a JSON list to an array, so its keys are "0", "1", … and each is unknown',
        'input' => '{"format":"apotheke-settings","version":1,"settings":["x","y"]}',
        'actor' => 'admin',
        'rows' => [],
    ],
    [
        'name' => 'an unknown key is ignored',
        'covers' => 'applied counts only what was written',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"nope":"x"}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'a protected key is ignored',
        'covers' => 'autofill_token is secret and logo is internal: neither is imported',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"autofill_token":"tok_injected","logo":"x.png"}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'a sign-in setting is ignored for a non-admin',
        'covers' => 'SEC-M1: the security section is admin-or-command-line only',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"session_days":"60","app_name":"X"}}',
        'actor' => 'nobody',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'a sign-in setting is applied for an admin',
        'covers' => 'SEC-M1, the other side',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"session_days":"60","app_name":"X"}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'a sign-in setting is applied for the anonymous admin',
        'covers' => 'sign-in off: v3 resolves role admin with anon false, so admits() is true',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"session_days":"60"}}',
        'actor' => 'anonymous_admin',
        'rows' => [],
    ],
    [
        'name' => 'a sign-in setting is ignored for a guest-browsing visitor',
        'covers' => 'the same role name with anon true: admits() is false, so the rule is not a role compare',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"session_days":"60"}}',
        'actor' => 'guest_browsing',
        'rows' => [],
    ],
    [
        'name' => 'an invalid value is reported and nothing of it is written',
        'covers' => 'errors[key] carries v3 sentence; the valid key beside it is written',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"page_size":"abc","app_name":"X"}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'applied counts only the keys that were written',
        'covers' => 'one applied, one ignored and one error in one import',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"app_name":"Y","nope":"z","page_size":"abc"}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'a JSON number for a string type arrives stringified',
        'covers' => 'the cast at :435: is_scalar becomes (string), and string accepts it',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"app_name":12345}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'an empty settings member writes nothing at all',
        'covers' => 'applied 0, and store() is never given a unit',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{}}',
        'actor' => 'admin',
        'rows' => ['app_name' => 'Before'],
    ],
    [
        'name' => 'moving the address clears the stored token',
        'covers' => 'token_cleared, and the token row emptied in the same write',
        'input' => '{"format":"apotheke-settings","version":1,"settings":{"autofill_url":"http://192.0.2.20:8080"}}',
        'actor' => 'admin',
        'rows' => ['autofill_url' => 'http://192.0.2.10:8080', 'autofill_token' => 'tok_live'],
    ],
];

$answers = [];
foreach ($cases as $index => $case) {
    $admin = $case['actor'] === 'admin' || $case['actor'] === 'anonymous_admin';
    [$svc, $repository] = $service('case-' . $index, $case['rows'], $admin);
    $answer = [
        'name' => $case['name'],
        'covers' => $case['covers'],
        'actor' => $case['actor'],
        'input' => $case['input'],
        'rows_before' => $rowsOf($repository),
    ];
    try {
        $answer['result'] = $svc->import($case['input']);
    } catch (UserError $e) {
        $answer['threw'] = $e->getMessage();
    }
    $answer['rows_after'] = $rowsOf($repository);
    $answers[] = $answer;
}

$omitted = array_values(array_diff(array_keys($exportRows), array_keys($export['settings'])));
sort($omitted, SORT_STRING);

echo json_encode([
    'php' => PHP_VERSION,
    'clock' => NOW,
    'export' => $export,
    // D316: the answer's own bytes, encoded the way `ControlPanelController::export()` :104 encodes them
    // (PRETTY | UNESCAPED_SLASHES | UNESCAPED_UNICODE). The test compares v4's body to this text rather
    // than to `JSON.stringify()` of `export`, so what it pins is PHP's encoder, not JS's.
    'export_body' => (string)json_encode($export, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
    'export_omitted' => $omitted,
    'export_invalid_rows' => [
        'rows' => ['recent_limit' => '"abc"', 'theme_default' => '"purple"'],
        'settings' => [
            'recent_limit' => $invalidExport['settings']['recent_limit'],
            'theme_default' => $invalidExport['settings']['theme_default'],
        ],
    ],
    'cases' => $answers,
    // D308: where PHP's `json_encode` and JS's `JSON.stringify` part company. `encoded` is PHP's own
    // text for the value; the test asserts JS's text beside it, so the boundary is a recorded fact
    // rather than a remembered threshold.
    // Two encoders, because they are two: `json` is `json_encode()` under `serialize_precision = -1`
    // (the shortest round-trip text, which is what an exported body carries) and `string` is PHP's
    // `(string)` cast under `precision = 14` (what a label or a form value would carry). D308 measured
    // the cast; the boundary for the export body is a different one, and both are recorded.
    'floats' => array_map(
        static fn (float $v): array => [
            'value' => $v,
            'json' => (string)json_encode($v),
            'string' => (string)$v,
        ],
        [1e13, 1e14, 1e21, 12345678901234.56],
    ),
], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n";
