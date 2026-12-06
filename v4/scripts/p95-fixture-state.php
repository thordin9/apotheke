<?php

declare(strict_types=1);

// P7.5's one seeded dataset (plan §5 Phase 7, D556): the same rows inserted into v3's SQLite database
// and into v4's, so the two apps render from one catalogue rather than each from its own seed.
//
//   php v4/scripts/p95-fixture-state.php <database.sqlite> [items=200]
//
// The shape is `list-fixture-state.php`'s — the inserts `CatalogTest::seed()` does — scaled to a
// catalogue large enough that the list's p95 is a measurement rather than noise, and deterministic so
// two runs over two databases agree row for row. Every taxonomy row is created here rather than read
// from the app's seed, because v3's seed and v4's need not hold the same locations.
//
// It wipes the tables it writes (both databases start from their own migrate + seed), so the catalogue
// is exactly this script's. On success it prints one JSON object: the ids the harness requests and the
// row counts the harness asserts on both sides.

require __DIR__ . '/../../modules/Core/Libraries/Text.php';

use Apotheke\Core\Libraries\Text;

$dbPath = $argv[1] ?? '';
$count = (int) ($argv[2] ?? 200);
if ($dbPath === '' || $count < 1) {
    fwrite(STDERR, "usage: php p95-fixture-state.php <database.sqlite> [items]\n");
    exit(2);
}

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);
$now = '2026-06-15 09:00:00';

foreach (['item_tags', 'items', 'tags', 'categories', 'locations'] as $table) {
    $db->exec("DELETE FROM $table");
}
// The search index is app-maintained (no triggers), so a wiped catalogue must not keep a previous
// run's entries.
foreach (['search_fts', 'search_docs'] as $table) {
    if ($db->querySingle("SELECT COUNT(*) FROM sqlite_master WHERE name = '$table'") > 0) {
        $db->exec("DELETE FROM $table");
    }
}
$db->exec("DELETE FROM sqlite_sequence WHERE name IN ('items','tags','categories','locations')");

/** Insert a taxonomy row and return its id. */
$loc = static function (string $name, ?int $parent) use ($db, $now): int {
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
    $ins = $db->prepare('INSERT INTO categories (name, name_key, is_default, created_at, sort_key) VALUES (?,?,0,?,?)');
    $ins->bindValue(1, $name);
    $ins->bindValue(2, Text::fold($name));
    $ins->bindValue(3, $now);
    $ins->bindValue(4, Text::natkey($name));
    $ins->execute();

    return (int) $db->lastInsertRowID();
};

// A five-location tree three deep and six categories, so the list's grouped counts have real work.
$garage = $loc('Garage', null);
$shelf = $loc('Shelf 2', $garage);
$box = $loc('Box 10', $shelf);
$attic = $loc('Attic', null);
$cellar = $loc('Cellar', null);
$locations = [$garage, $shelf, $box, $attic, $cellar];
$categories = [$cat('Tools'), $cat('Food'), $cat('Garden'), $cat('Books'), $cat('Toys'), $cat('Clothes')];

$tagIds = [];
foreach (['winter', 'heavy', 'fragile', 'spare'] as $name) {
    $ins = $db->prepare('INSERT INTO tags (name, name_key, sort_key, created_at) VALUES (?,?,?,?)');
    $ins->bindValue(1, $name);
    $ins->bindValue(2, Text::fold($name));
    $ins->bindValue(3, Text::natkey($name));
    $ins->bindValue(4, $now);
    $ins->execute();
    $tagIds[] = (int) $db->lastInsertRowID();
}

$ins = $db->prepare('INSERT INTO items (name, location_id, category_id, quantity, min_qty, expires_on, value_cents,
        lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
$tagLink = $db->prepare('INSERT INTO item_tags (item_id, tag_id) VALUES (?,?)');

$ids = [];
for ($i = 1; $i <= $count; $i++) {
    $name = sprintf('Item %03d', $i);
    $notes = $i % 4 === 0 ? 'spare part ' . $i : '';
    // Spread the attributes so a fifth of the catalogue is expiring, a sixth is lent, and so on; the
    // spread is deterministic and identical on both sides.
    $location = $locations[$i % count($locations)];
    $category = $categories[$i % count($categories)];
    $qty = $i % 7;
    $min = $i % 5 === 0 ? 2 : null;
    $exp = $i % 5 === 0 ? '2026-06-20' : ($i % 9 === 0 ? '2027-01-01' : null);
    $value = $i % 3 === 0 ? 1299 + $i : null;
    $lentTo = $i % 6 === 0 ? 'Borrower ' . $i : null;
    $lentAt = $lentTo === null ? null : '2026-05-01';
    $lentDue = $lentTo === null ? null : '2026-07-01';
    $fav = $i % 13 === 0 ? 1 : 0;
    // Timestamps spread over the year before the frozen clock, so "this week"/"this month" counts are
    // real numbers rather than zero.
    $created = date('Y-m-d H:i:s', strtotime($now) - ($count - $i) * 3600 * 26);
    $ins->reset();
    $ins->bindValue(1, $name);
    $ins->bindValue(2, $location, SQLITE3_INTEGER);
    $ins->bindValue(3, $category, SQLITE3_INTEGER);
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
    $ins->bindValue(15, $created);
    $ins->bindValue(16, $created);
    $ins->execute();
    $id = (int) $db->lastInsertRowID();
    $ids[] = $id;
    if ($i % 4 === 1) {
        $tagLink->reset();
        $tagLink->bindValue(1, $id, SQLITE3_INTEGER);
        $tagLink->bindValue(2, $tagIds[$i % count($tagIds)], SQLITE3_INTEGER);
        $tagLink->execute();
    }
}

$detail = (int) $ids[intdiv($count, 2) - 1];

echo json_encode([
    'items' => count($ids),
    'detail_item' => $detail,
    'locations' => count($locations),
    'categories' => count($categories),
    'tags' => count($tagIds),
], JSON_UNESCAPED_SLASHES) . "\n";
