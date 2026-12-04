<?php

declare(strict_types=1);

// The list fixture's dataset (plan §5 S2.2b): the six items `CatalogTest::seed()` builds, inserted
// into the capture's own database in the same shape, plus the two taxonomy rows the filters need and
// the one tag. Written as a script rather than through the item form because that is what the test it
// mirrors does (`tests/Modules/Catalog/CatalogTest.php:290-305`), and because a form POST would need
// the app to boot per request (this runs once, before the server starts).
//
// Every `sort_key` and `name_key` is the app's own `Text::natkey()` / `Text::fold()`, not a
// reimplementation, so the rows are what `ItemRepository::save()` would have written.
//
// Then it dumps every row it wrote — and the seeded taxonomy it did not — as JSON, which the v4 test
// inserts verbatim. A capture whose dataset is only described in prose is a capture nobody can replay.

require __DIR__ . '/../../modules/Core/Libraries/Text.php';

use Apotheke\Core\Libraries\Text;

$dbPath = $argv[1];
$outPath = $argv[2];

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);

$now = '2026-06-15 09:00:00';

$loc = static function (string $name, ?int $parent) use ($db, $now): int {
    $stmt = $db->prepare('SELECT id FROM locations WHERE name_key = ?');
    $stmt->bindValue(1, Text::fold($name));
    $existing = (int) ($stmt->execute()->fetchArray(SQLITE3_NUM)[0] ?? 0);
    if ($existing > 0) {
        return $existing;
    }
    $ins = $db->prepare('INSERT INTO locations (name, name_key, is_default, created_at, sort_key, parent_id) VALUES (?,?,0,?,?,?)');
    $ins->bindValue(1, $name);
    $ins->bindValue(2, Text::fold($name));
    $ins->bindValue(3, $now);
    $ins->bindValue(4, Text::natkey($name));
    $parent === null ? $ins->bindValue(5, null, SQLITE3_NULL) : $ins->bindValue(5, $parent, SQLITE3_INTEGER);
    $ins->execute();

    return (int) $db->lastInsertRowID();
};

$cat = static function (string $name) use ($db, $now): int {
    $stmt = $db->prepare('SELECT id FROM categories WHERE name_key = ?');
    $stmt->bindValue(1, Text::fold($name));
    $existing = (int) ($stmt->execute()->fetchArray(SQLITE3_NUM)[0] ?? 0);
    if ($existing > 0) {
        return $existing;
    }
    $ins = $db->prepare('INSERT INTO categories (name, name_key, is_default, created_at, sort_key) VALUES (?,?,0,?,?)');
    $ins->bindValue(1, $name);
    $ins->bindValue(2, Text::fold($name));
    $ins->bindValue(3, $now);
    $ins->bindValue(4, Text::natkey($name));
    $ins->execute();

    return (int) $db->lastInsertRowID();
};

$garage = (int) $db->querySingle("SELECT id FROM locations WHERE name = 'Garage'");
if ($garage === 0) {
    fwrite(STDERR, "the seed wrote no Garage location\n");
    exit(1);
}
$shelf = $loc('Shelf 2', $garage);
$box10 = $loc('Box 10', $shelf);
$attic = (int) $db->querySingle("SELECT id FROM locations WHERE name = 'Attic'");
$tools = $cat('Tools');
$food = $cat('Food');

// name, location, category, qty, min, expires, value_cents, lent_to, lent_at, lent_due, favourite, notes, created_at
$rows = [
    ['Hammer', $shelf, $tools, 1, null, null, 1999, null, null, null, 1, 'claw', '2026-01-02 08:00:00'],
    ['Apple', null, $food, 3, 5, '2026-06-10', null, null, null, null, 0, '', '2026-02-01 23:30:00'],
    ['Saw', $garage, $tools, 2, null, null, 4550, 'Bob', '2026-05-01', '2026-06-01', 0, '', '2026-03-01 12:00:00'],
    ['Screwdriver set', $box10, $tools, 1, null, null, 1250, 'Ann', '2026-05-01', '2026-07-01', 0, 'philips', '2026-04-15 00:30:00'],
    ['Milk', $attic, $food, 0, 1, '2026-06-18', 129, null, null, null, 0, '', '2026-05-20 10:00:00'],
    ['Notebook', null, null, 7, null, '2027-01-01', null, null, null, null, 0, 'A5 dotted', '2026-06-15 08:00:00'],
];

$ins = $db->prepare('INSERT INTO items (name, location_id, category_id, quantity, min_qty, expires_on, value_cents,
        lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
foreach ($rows as [$name, $location, $category, $qty, $min, $exp, $value, $lentTo, $lentAt, $lentDue, $fav, $notes, $at]) {
    $ins->reset();
    $ins->bindValue(1, $name);
    $location === null ? $ins->bindValue(2, null, SQLITE3_NULL) : $ins->bindValue(2, $location, SQLITE3_INTEGER);
    $category === null ? $ins->bindValue(3, null, SQLITE3_NULL) : $ins->bindValue(3, $category, SQLITE3_INTEGER);
    $ins->bindValue(4, $qty, SQLITE3_INTEGER);
    $min === null ? $ins->bindValue(5, null, SQLITE3_NULL) : $ins->bindValue(5, $min, SQLITE3_INTEGER);
    $exp === null ? $ins->bindValue(6, null, SQLITE3_NULL) : $ins->bindValue(6, $exp, SQLITE3_TEXT);
    $value === null ? $ins->bindValue(7, null, SQLITE3_NULL) : $ins->bindValue(7, $value, SQLITE3_INTEGER);
    $lentTo === null ? $ins->bindValue(8, null, SQLITE3_NULL) : $ins->bindValue(8, $lentTo, SQLITE3_TEXT);
    $lentAt === null ? $ins->bindValue(9, null, SQLITE3_NULL) : $ins->bindValue(9, $lentAt, SQLITE3_TEXT);
    $lentDue === null ? $ins->bindValue(10, null, SQLITE3_NULL) : $ins->bindValue(10, $lentDue, SQLITE3_TEXT);
    $ins->bindValue(11, $fav, SQLITE3_INTEGER);
    $ins->bindValue(12, $notes);
    $ins->bindValue(13, Text::natkey($name));
    $ins->bindValue(14, Text::fold($name . ' ' . $notes));
    $ins->bindValue(15, $at);
    $ins->bindValue(16, $at);
    $ins->execute();
}

$db->exec("INSERT INTO tags (name, name_key, sort_key, created_at) VALUES ('winter', 'winter', 'winter', '2026-01-01')");
$db->exec('INSERT INTO item_tags (item_id, tag_id) VALUES (1, 1)');

/** Every row the test must recreate, column for column. */
$dump = static function (string $sql, string $key) use ($db): array {
    $q = $db->query($sql);
    $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $rows[] = $r;
    }

    return [$key => $rows];
};

$dataset = [];
foreach ([
    'locations' => 'SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id',
    'categories' => 'SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id',
    'items' => 'SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, lent_to, lent_at,
        lent_due, favourite, notes, sort_key, search, created_at, updated_at FROM items ORDER BY id',
    'tags' => 'SELECT id, name, name_key, sort_key, created_at FROM tags ORDER BY id',
    'item_tags' => 'SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id',
] as $key => $sql) {
    $dataset += $dump($sql, $key);
}

file_put_contents($outPath, json_encode($dataset, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'dataset: ' . count($dataset['items']) . " items, ids garage=$garage shelf=$shelf box10=$box10 attic=$attic tools=$tools food=$food\n";
