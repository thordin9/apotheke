<?php

declare(strict_types=1);

// The undo fixture's state (plan §5 S2.2e-4, D473): the rows and the FILES the replay cannot ask v3
// for, because no route in this slice creates them.
//
//   1. Photos and attachments on three items, so a delete has something to keep and something to
//      remove: item 1 (three photos and one attachment, the item the restore answers), item 2 (one
//      photo, deleted by the fetch arm) and item 5 (one photo, deleted with undo OFF — the answer
//      that shows `$keepFiles` false removing the served copy).
//   2. The served copies THEMSELVES, in DATA_DIR/images and DATA_DIR/thumbs, mtime pinned to 0 so
//      the ETag v3 prints (`"<name>-<mtime>"`) is the one `MemoryBlobs` reports with `uploadedAt`
//      0. Without the bytes `/media/full/<name>` would answer 404 before the delete and after it,
//      and `$keepFiles` could not be observed at all.
//   3. Two roles no built-in one gives: `maker` (`view`, `create` — no `edit`, no `delete`, so the
//      delete's 403 and the undo's 403 are the filter's) and `undoer` (`view`, `edit` — no
//      `delete`, so the same account is allowed the undo and refused the delete).
//   4. `undo_tokens` and `activity` start empty, so every row in the end state is one the capture
//      wrote.
//
// The dataset (six items, the taxonomy) is `list-fixture-state.php`'s, run first, so this fixture
// describes the same catalog the list, filters, item, form and save fixtures do.

$dbPath = $argv[1];
$outPath = $argv[2];
$idsPath = $argv[3] ?? '';
$dataDir = $argv[4] ?? '';
$mediaDir = $argv[5] ?? '';

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);

$now = '2026-06-15 09:00:00';

$dump = static function (string $sql) use ($db): array {
    $q = $db->query($sql);
    $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $rows[] = $r;
    }

    return $rows;
};

// --- the rows ------------------------------------------------------------------------------------
$db->exec('DELETE FROM item_photos');
$db->exec('DELETE FROM item_attachments');
$db->exec('DELETE FROM undo_tokens');
$db->exec('DELETE FROM activity');

$photo = $db->prepare('INSERT INTO item_photos (item_id, file, position, created_at) VALUES (?,?,?,?)');
$photos = [
    [1, 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg', 0],
    [1, 'b2c3d4e5f60718293a4b5c6d7e8f9012.jpg', 1],
    [1, 'c3d4e5f60718293a4b5c6d7e8f901230.jpg', 2],
    [2, 'd4e5f60718293a4b5c6d7e8f90123456.jpg', 0],
    [5, 'e5f60718293a4b5c6d7e8f9012345678.jpg', 0],
];
foreach ($photos as [$itemId, $file, $position]) {
    $photo->reset();
    $photo->bindValue(1, $itemId, SQLITE3_INTEGER);
    $photo->bindValue(2, $file);
    $photo->bindValue(3, $position, SQLITE3_INTEGER);
    $photo->bindValue(4, $now);
    $photo->execute();
}
// The cover mirrors the first photo, which is what `ItemView` and the delete both read.
$db->exec("UPDATE items SET image = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg' WHERE id = 1");
$db->exec("UPDATE items SET image = 'd4e5f60718293a4b5c6d7e8f90123456.jpg' WHERE id = 2");
$db->exec("UPDATE items SET image = 'e5f60718293a4b5c6d7e8f9012345678.jpg' WHERE id = 5");

$att = $db->prepare('INSERT INTO item_attachments (item_id, file, name, mime, size, created_at) VALUES (?,?,?,?,?,?)');
$att->bindValue(1, 1, SQLITE3_INTEGER);
$att->bindValue(2, 'f6071829304a5b6c7d8e9f0011223344.pdf');
$att->bindValue(3, 'manual.pdf');
$att->bindValue(4, 'application/pdf');
$att->bindValue(5, 4711, SQLITE3_INTEGER);
$att->bindValue(6, $now);
$att->execute();

// --- the served copies and their thumbnails, mtime 0 ---------------------------------------------
$jpeg = static function (): string {
    if (!extension_loaded('gd')) {
        // A minimal JPEG: the fixture only needs bytes and a length; the decoder is not exercised.
        return "\xFF\xD8\xFF\xD9";
    }
    $im = imagecreatetruecolor(8, 8);
    imagefill($im, 0, 0, imagecolorallocate($im, 40, 90, 160));
    ob_start();
    imagejpeg($im, null, 90);
    $bytes = (string) ob_get_clean();
    imagedestroy($im);

    return $bytes;
};
$bytes = $jpeg();
foreach ([$mediaDir . '/images', $mediaDir . '/thumbs', rtrim($dataDir, '/') . '/files'] as $dir) {
    if (!is_dir($dir)) {
        mkdir($dir, 0775, true);
    }
}
foreach ($photos as [, $file]) {
    foreach (['images' => $mediaDir, 'thumbs' => $mediaDir] as $kind => $dir) {
        $path = rtrim($dir, '/') . '/' . $kind . '/' . $file;
        file_put_contents($path, $bytes);
        touch($path, 0);
    }
}
$attachmentPath = rtrim($dataDir, '/') . '/files/' . 'f6071829304a5b6c7d8e9f0011223344.pdf';
file_put_contents($attachmentPath, "%PDF-1.4\nfixture\n");
touch($attachmentPath, 0);

// --- two tokens no route in this slice mints ------------------------------------------------------
// A bulk action's token carries a `back`, and `undoAction()` accepts it only when it is a path plus a
// query (`#^/\?[^\r\n]*$#D`). Both arms are captured: one that matches and one that does not. The
// items list is empty, so the undo restores nothing (`ids: []`, `undone=0`) and what the answer shows
// is the redirect decision alone.
$token = $db->prepare('INSERT INTO undo_tokens (token, action, label, payload, files, created_at, expires_at) VALUES (?,?,?,?,?,?,?)');
foreach ([
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bulk move', 'Moved 0 items', '{"items":[],"back":"/?q=apple"}'],
    ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bulk move', 'Moved 0 items', '{"items":[],"back":"//evil.example/x"}'],
] as [$tokenHex, $action, $label, $payload]) {
    $token->reset();
    $token->bindValue(1, $tokenHex);
    $token->bindValue(2, $action);
    $token->bindValue(3, $label);
    $token->bindValue(4, $payload);
    $token->bindValue(5, '[]');
    $token->bindValue(6, $now);
    $token->bindValue(7, '2026-06-15 09:00:30');
    $token->execute();
}

// --- the two roles --------------------------------------------------------------------------------
$stmt = $db->prepare("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,?)");
foreach ([
    ['maker', 'Maker', '["view","create"]', $now],
    ['undoer', 'Undoer', '["view","edit"]', $now],
] as [$key, $name, $perms, $at]) {
    $stmt->reset();
    $stmt->bindValue(1, $key);
    $stmt->bindValue(2, $name);
    $stmt->bindValue(3, $perms);
    $stmt->bindValue(4, $at);
    $stmt->execute();
}
$user = $db->prepare("INSERT INTO users (username, username_key, password_hash, role, created_at, last_login_at, session_epoch)
    VALUES (?, ?, ?, ?, ?, NULL, '')");
foreach ([['maker', 'maker-password'], ['undoer', 'undoer-password']] as [$username, $password]) {
    $user->reset();
    $user->bindValue(1, $username);
    $user->bindValue(2, $username);
    $user->bindValue(3, password_hash($password, PASSWORD_DEFAULT));
    $user->bindValue(4, $username);
    $user->bindValue(5, $now);
    $user->execute();
}

// --- the ids the capture's paths need --------------------------------------------------------------
if ($idsPath !== '') {
    file_put_contents($idsPath, implode("\n", [
        'HAMMER=' . (int) $db->querySingle("SELECT id FROM items WHERE name = 'Hammer'"),
        'APPLE=' . (int) $db->querySingle("SELECT id FROM items WHERE name = 'Apple'"),
        'MILK=' . (int) $db->querySingle("SELECT id FROM items WHERE name = 'Milk'"),
        'SAW=' . (int) $db->querySingle("SELECT id FROM items WHERE name = 'Saw'"),
        'FOOD=' . (int) $db->querySingle("SELECT id FROM categories WHERE name = 'Food'"),
        'NOTEBOOK=' . (int) $db->querySingle("SELECT id FROM items WHERE name = 'Notebook'"),
    ]) . "\n");
}

$state = [
    'locations' => $dump('SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id'),
    'categories' => $dump('SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id'),
    'items' => $dump('SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, lent_to, lent_at,
        lent_due, favourite, notes, sort_key, search, created_at, updated_at, image, purchase_date, serial, barcode FROM items ORDER BY id'),
    'tags' => $dump('SELECT id, name, name_key, sort_key, created_at FROM tags ORDER BY id'),
    'item_tags' => $dump('SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id'),
    'item_photos' => $dump('SELECT id, item_id, file, position, created_at FROM item_photos ORDER BY id'),
    'item_attachments' => $dump('SELECT id, item_id, file, name, mime, size, created_at FROM item_attachments ORDER BY id'),
    'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
    'roles' => $dump("SELECT role_key, name, perms, builtin FROM roles WHERE role_key IN ('maker','undoer') ORDER BY role_key"),
    'undo_tokens' => $dump('SELECT COUNT(*) AS n FROM undo_tokens'),
    'undo_seed' => $dump('SELECT token, action, label, payload, files, created_at, expires_at FROM undo_tokens ORDER BY token'),
    'activity' => $dump('SELECT COUNT(*) AS n FROM activity'),
];

file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'state: ' . count($state['items']) . ' items, ' . count($state['item_photos']) . ' photos, '
    . count($state['item_attachments']) . " attachments\n";
