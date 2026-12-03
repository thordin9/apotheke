<?php

declare(strict_types=1);

/**
 * The database half of `gen-imports-fixture.sh` (plan §5 Phase 5 S5b, D255): the `imports` rows, the
 * stored files and the catalogue the three CSV API routes are captured against.
 *
 *     php imports-fixture-state.php catalogue        # a tag and one item the file updates, sees as-is
 *     php imports-fixture-state.php rows             # imports 2, 3 and 4 with their stored files
 *     php imports-fixture-state.php gone             # import 3's file deleted (the 410's cause)
 *
 * Why a separate file rather than page requests: the import's own upload route creates import 1 (that
 * is a capture), and every other state — a finished import, an upload whose file was swept, another
 * account's upload — cannot be made through the API at all. They are written the way v3's own code
 * writes them, `name_key` through `Text::fold()`, `sort_key` through `Text::natkey()`, so the dry run
 * is exercised by the app's own keys.
 *
 * The catalogue is deliberately small and chosen so the preview proves things:
 *   - `camping` is the only tag that exists, so a row's `kitchen`, `gift` and `outdoor` are *made*
 *   - the seed's `Garage` exists but `Shelf 2` does not, so a path creates one segment and finds the other
 *   - the seed's category `Kitchen` exists and `Garden` does not
 *   - item 1 is `Mug` in `Garage` / `Kitchen`, quantity 3: one CSV row updates it, one matches it exactly
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';

use Apotheke\Core\Libraries\Text;

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
$db->enableExceptions(true);

$verb = $argv[1] ?? '';
$at = '2026-01-02 10:00:00';

$tag = static function (int $id, string $name) use ($db, $at): void {
    $statement = $db->prepare('INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (:id, :name, :key, :sort, :at)');
    $statement->bindValue(':id', $id, SQLITE3_INTEGER);
    $statement->bindValue(':name', $name);
    $statement->bindValue(':key', Text::fold($name));
    $statement->bindValue(':sort', Text::natkey($name));
    $statement->bindValue(':at', $at);
    $statement->execute();
};

if ($verb === 'catalogue') {
    $tag(1, 'camping');
    // Item 1: the row two CSV lines address by id — one updates its quantity, one matches it.
    $lookup = static function (string $table, string $name) use ($db): int {
        $find = $db->prepare('SELECT id FROM ' . $table . ' WHERE name_key = :key');
        $find->bindValue(':key', Text::fold($name));
        $row = $find->execute()->fetchArray(SQLITE3_ASSOC);
        if ($row === false) {
            throw new RuntimeException('the seed has no ' . $table . ' row named ' . $name);
        }

        return (int) $row['id'];
    };
    $garage = $lookup('locations', 'Garage');
    $kitchen = $lookup('categories', 'Kitchen');
    $statement = $db->prepare(
        'INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
         VALUES (1, :name, :location, :category, 3, \'\', NULL, :search, :at, :at, :sort)',
    );
    $statement->bindValue(':name', 'Mug');
    $statement->bindValue(':location', $garage, SQLITE3_INTEGER);
    $statement->bindValue(':category', $kitchen, SQLITE3_INTEGER);
    $statement->bindValue(':search', Text::fold('Mug'));
    $statement->bindValue(':at', $at);
    $statement->bindValue(':sort', Text::natkey('Mug'));
    $statement->execute();
    echo "tags=1 items=1\n";
    exit(0);
}

if ($verb === 'users') {
    // Three accounts beside the seeded admin: `ed` and `eli` are editors (the `import` permission),
    // `vera` is a viewer — the 403 the API's permission filter answers.
    $insert = $db->prepare(
        'INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
         VALUES (:name, :key, :hash, :role, \'active\', :at, NULL, \'\')',
    );
    foreach ([['ed', 'editor'], ['eli', 'editor'], ['vera', 'viewer']] as [$name, $role]) {
        $insert->bindValue(':name', $name);
        $insert->bindValue(':key', Text::fold($name));
        $insert->bindValue(':hash', password_hash((string) getenv('APP_PASSWORD'), PASSWORD_DEFAULT));
        $insert->bindValue(':role', $role);
        $insert->bindValue(':at', $at);
        $insert->execute();
    }
    echo "users=3\n";
    exit(0);
}

if ($verb === 'rows' || $verb === 'gone') {
    $dir = $dataDir . '/tmp';
    if (!is_dir($dir)) {
        mkdir($dir, 0775, true);
    }
    $write = static function (int $id, string $csv) use ($dir): void {
        file_put_contents($dir . '/import-' . $id . '.csv', $csv);
    };
    if ($verb === 'gone') {
        $victim = $dir . '/import-3.csv';
        if (is_file($victim)) {
            unlink($victim);
        }
        echo "gone=3\n";
        exit(0);
    }
    // The mapping and options each row stores are what `upload()` would have written for it.
    $mapping = static fn (string $header): string => json_encode(
        Apotheke\ImportExport\Imports::autoMap(explode(',', $header)),
        JSON_UNESCAPED_UNICODE,
    );
    $header = 'id,name,location,category,quantity,notes,tags,value,purchase_date,serial,barcode,min_qty,expires_on,lent_to,lent_due';
    $tiny = $header . "\n,Mug,Garage,Kitchen,3,,,,,,,,,,\n";

    // 2: finished, with the result its commit recorded — the 409's subject and the one `show()` does
    // not read the file for.
    $insert = $db->prepare(
        'INSERT INTO imports (id, file_name, status, total_rows, mapping, options, result, actor, created_at, finished_at)
         VALUES (:id, :name, :status, :rows, :mapping, :options, :result, :actor, :at, :finished)',
    );
    $insert->bindValue(':id', 2, SQLITE3_INTEGER);
    $insert->bindValue(':name', 'imported.csv');
    $insert->bindValue(':status', 'done');
    $insert->bindValue(':rows', 1, SQLITE3_INTEGER);
    $insert->bindValue(':mapping', $mapping($header));
    $insert->bindValue(':options', json_encode(['create' => true, 'skip_errors' => false]));
    $insert->bindValue(':result', json_encode([
        'created' => 1, 'updated' => 0, 'unchanged' => 0, 'skipped' => 0,
        'made' => ['location' => [], 'category' => [], 'tag' => []],
    ], JSON_UNESCAPED_UNICODE));
    $insert->bindValue(':actor', 'admin');
    $insert->bindValue(':at', $at);
    $insert->bindValue(':finished', $at);
    $insert->execute();
    $write(2, $tiny);

    // 3: uploaded, its file swept — `rows()` answers 410.
    $insert->bindValue(':id', 3, SQLITE3_INTEGER);
    $insert->bindValue(':name', 'swept.csv');
    $insert->bindValue(':status', 'uploaded');
    $insert->bindValue(':rows', 1, SQLITE3_INTEGER);
    $insert->bindValue(':mapping', $mapping($header));
    $insert->bindValue(':options', json_encode(['create' => true, 'skip_errors' => false]));
    $insert->bindValue(':result', null, SQLITE3_NULL);
    $insert->bindValue(':actor', 'admin');
    $insert->bindValue(':at', $at);
    $insert->bindValue(':finished', null, SQLITE3_NULL);
    $insert->execute();
    $write(3, $tiny);

    // 4: somebody else's upload — `ed` gets the same 404 a missing id gets.
    $insert->bindValue(':id', 4, SQLITE3_INTEGER);
    $insert->bindValue(':name', 'theirs.csv');
    $insert->bindValue(':status', 'uploaded');
    $insert->bindValue(':rows', 1, SQLITE3_INTEGER);
    $insert->bindValue(':mapping', $mapping($header));
    $insert->bindValue(':options', json_encode(['create' => true, 'skip_errors' => false]));
    $insert->bindValue(':result', null, SQLITE3_NULL);
    $insert->bindValue(':actor', 'eli');
    $insert->bindValue(':at', $at);
    $insert->bindValue(':finished', null, SQLITE3_NULL);
    $insert->execute();
    $write(4, $tiny);

    echo "rows=3\n";
    exit(0);
}

fwrite(STDERR, "usage: imports-fixture-state.php catalogue|rows|gone\n");
exit(2);
