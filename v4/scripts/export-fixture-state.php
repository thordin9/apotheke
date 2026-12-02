<?php

declare(strict_types=1);

/**
 * The database half of `gen-export-fixture.sh` (plan §5 Phase 5 S5a, D248): the catalogue a real v3
 * install would hold when `GET /export.csv` is asked for it.
 *
 *     php export-fixture-state.php catalogue   # locations, categories, tags and eight items
 *     php export-fixture-state.php empty       # the same database with no items left
 *
 * Why this is a separate file rather than a page request: every item in a v3 install is created
 * through a form on `/item`, so a capture that built its catalogue that way would depend on a second
 * surface's behaviour. The fixture is about one route's bytes; the rows are written the way v3's own
 * repositories write them — `name_key` through `Text::fold()`, `sort_key` through `Text::natkey()`,
 * timestamps from a pinned clock — so the export's ORDER BY is exercised by the app's own keys rather
 * than by hand-typed strings.
 *
 * The eight items exist to make the file prove things:
 *   - a name starting `=` and one starting `'=` (protect() adds an apostrophe; unprotect() takes it off)
 *   - a name holding a comma, a double quote and a backslash (quoting and doubling)
 *   - a name and a location with an accent (UTF-8 bytes, and `Text::fold()`'s effect on sort keys)
 *   - notes with a newline in them (a quoted field spanning two lines)
 *   - rows with no location and no category (NULL LAST in the export's ORDER BY)
 *   - `value_cents` null and set, `min_qty` null and set, `image` null and set, tags on two items
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
// Constraint failures are errors here, not warnings: a silent INSERT would make the capture describe a
// catalogue nobody wrote (the first run of this script did exactly that, against the seed's own rows).
$db->enableExceptions(true);

$verb = $argv[1] ?? '';
if ($verb === 'empty') {
    $db->exec('DELETE FROM item_tags');
    $db->exec('DELETE FROM items');
    echo "items=0\n";
    exit(0);
}
if ($verb !== 'catalogue') {
    fwrite(STDERR, "usage: export-fixture-state.php catalogue|empty\n");
    exit(2);
}

$at = '2026-01-01 00:00:00';

$location = static function (int $id, string $name) use ($db, $at): void {
    $statement = $db->prepare('INSERT INTO locations (id, name, name_key, is_default, created_at, sort_key) VALUES (:id, :name, :key, 0, :at, :sort)');
    $statement->bindValue(':id', $id, SQLITE3_INTEGER);
    $statement->bindValue(':name', $name);
    $statement->bindValue(':key', \Apotheke\Core\Libraries\Text::fold($name));
    $statement->bindValue(':at', $at);
    $statement->bindValue(':sort', \Apotheke\Core\Libraries\Text::natkey($name));
    $statement->execute();
};

$category = static function (int $id, string $name) use ($db, $at): void {
    $statement = $db->prepare('INSERT INTO categories (id, name, name_key, is_default, created_at, sort_key) VALUES (:id, :name, :key, 0, :at, :sort)');
    $statement->bindValue(':id', $id, SQLITE3_INTEGER);
    $statement->bindValue(':name', $name);
    $statement->bindValue(':key', \Apotheke\Core\Libraries\Text::fold($name));
    $statement->bindValue(':at', $at);
    $statement->bindValue(':sort', \Apotheke\Core\Libraries\Text::natkey($name));
    $statement->execute();
};

$tag = static function (int $id, string $name) use ($db, $at): void {
    $statement = $db->prepare('INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (:id, :name, :key, :sort, :at)');
    $statement->bindValue(':id', $id, SQLITE3_INTEGER);
    $statement->bindValue(':name', $name);
    $statement->bindValue(':key', \Apotheke\Core\Libraries\Text::fold($name));
    $statement->bindValue(':sort', \Apotheke\Core\Libraries\Text::natkey($name));
    $statement->bindValue(':at', $at);
    $statement->execute();
};

$item = static function (array $row) use ($db, $at): void {
    $statement = $db->prepare(
        'INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key,
            value_cents, purchase_date, serial, min_qty, lent_to, lent_at, lent_due, expires_on, barcode)
         VALUES (:id, :name, :location, :category, :quantity, :notes, :image, :search, :at, :at, :sort,
            :value, :purchase, :serial, :min, :lent_to, :lent_at, :lent_due, :expires, :barcode)'
    );
    $statement->bindValue(':id', $row['id'], SQLITE3_INTEGER);
    $statement->bindValue(':name', $row['name']);
    $statement->bindValue(':location', $row['location'] ?? null, $row['location'] === null ? SQLITE3_NULL : SQLITE3_INTEGER);
    $statement->bindValue(':category', $row['category'] ?? null, $row['category'] === null ? SQLITE3_NULL : SQLITE3_INTEGER);
    $statement->bindValue(':quantity', $row['quantity'], SQLITE3_INTEGER);
    $statement->bindValue(':notes', $row['notes']);
    $statement->bindValue(':image', $row['image'] ?? null, $row['image'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':search', \Apotheke\Core\Libraries\Text::fold($row['name'] . ' ' . $row['notes']));
    $statement->bindValue(':at', $at);
    $statement->bindValue(':sort', \Apotheke\Core\Libraries\Text::natkey($row['name']));
    $statement->bindValue(':value', $row['value'] ?? null, $row['value'] === null ? SQLITE3_NULL : SQLITE3_INTEGER);
    $statement->bindValue(':purchase', $row['purchase'] ?? null, $row['purchase'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':serial', $row['serial'] ?? '');
    $statement->bindValue(':min', $row['min'] ?? null, $row['min'] === null ? SQLITE3_NULL : SQLITE3_INTEGER);
    $statement->bindValue(':lent_to', $row['lent_to'] ?? null, $row['lent_to'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':lent_at', $row['lent_at'] ?? null, $row['lent_at'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':lent_due', $row['lent_due'] ?? null, $row['lent_due'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':expires', $row['expires'] ?? null, $row['expires'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->bindValue(':barcode', $row['barcode'] ?? null, $row['barcode'] === null ? SQLITE3_NULL : SQLITE3_TEXT);
    $statement->execute();
};

// The starter rows `apotheke:seed` creates are removed first: this capture is about the eight items
// below, and their ids have to be the ones the fixture names.
$db->exec('DELETE FROM item_tags');
$db->exec('DELETE FROM items');
$db->exec('DELETE FROM tags');
$db->exec('DELETE FROM locations');
$db->exec('DELETE FROM categories');

$location(1, 'Garage');
$location(2, 'Attic');
$location(3, 'Café');
$category(1, 'Tools');
$category(2, 'Books');
$tag(1, 'red');
$tag(2, 'Blue');
$tag(3, 'zebra');

$item(['id' => 1, 'name' => 'Sledgehammer', 'location' => 1, 'category' => 1, 'quantity' => 2, 'notes' => 'Heavy head.',
    'image' => null, 'value' => 2499, 'purchase' => '2025-03-04', 'serial' => 'SN-1', 'min' => 1,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => '4006381333931']);
$item(['id' => 2, 'name' => '=SUM(A1:A2)', 'location' => null, 'category' => null, 'quantity' => 1, 'notes' => '',
    'image' => null, 'value' => null, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => null]);
$item(['id' => 3, 'name' => "'=not a formula", 'location' => 2, 'category' => null, 'quantity' => 3, 'notes' => '',
    'image' => null, 'value' => 1000000, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => 'Ada', 'lent_at' => '2025-12-01 09:00:00', 'lent_due' => '2025-12-20', 'expires' => null, 'barcode' => null]);
$item(['id' => 4, 'name' => 'Bolt, 8mm "heavy" \ steel', 'location' => 1, 'category' => 1, 'quantity' => 10,
    'notes' => "Line one\nline two", 'image' => 'bolt.jpg', 'value' => 5, 'purchase' => null, 'serial' => '',
    'min' => 0, 'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => '2027-06-30', 'barcode' => null]);
$item(['id' => 5, 'name' => 'Café cup', 'location' => 3, 'category' => 2, 'quantity' => 1, 'notes' => '',
    'image' => null, 'value' => 350, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => null]);
$item(['id' => 6, 'name' => 'Zebra', 'location' => null, 'category' => 2, 'quantity' => 0, 'notes' => '',
    'image' => null, 'value' => null, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => null]);
$item(['id' => 7, 'name' => 'apple', 'location' => 1, 'category' => 1, 'quantity' => 5, 'notes' => '',
    'image' => null, 'value' => 0, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => null]);
$item(['id' => 8, 'name' => 'Ångström', 'location' => 2, 'category' => 2, 'quantity' => 1, 'notes' => '',
    'image' => null, 'value' => null, 'purchase' => null, 'serial' => '', 'min' => null,
    'lent_to' => null, 'lent_at' => null, 'lent_due' => null, 'expires' => null, 'barcode' => null]);

foreach ([[1, 1], [1, 3], [4, 2], [4, 1], [6, 3]] as [$itemId, $tagId]) {
    $statement = $db->prepare('INSERT INTO item_tags (item_id, tag_id) VALUES (:item, :tag)');
    $statement->bindValue(':item', $itemId, SQLITE3_INTEGER);
    $statement->bindValue(':tag', $tagId, SQLITE3_INTEGER);
    $statement->execute();
}

$count = (int) $db->querySingle('SELECT COUNT(*) FROM items');
echo 'items=', $count, "\n";
