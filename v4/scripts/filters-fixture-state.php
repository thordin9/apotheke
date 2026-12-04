<?php

declare(strict_types=1);

// The saved-filters fixture's starting state (plan §5 S2.2c): a second account with the built-in
// `viewer` role, so "403 without edit" is captured from v3 rather than asserted from v4's own rules,
// and the three tables the replay must recreate before its first request.
//
// The dataset (items, locations, categories, tags) is `list-fixture-state.php`'s — the same script the
// list fixture uses, run first — because `describe()` needs a location PATH and a tag in use, and
// re-using the row set means the two fixtures describe the same catalog.
//
// Written as SQL, not through the app, for the same reason the list fixture's dataset is: there is no
// user form on this page, and the rows are what `Accounts::create()` would have written.
//
// Output: the three tables verbatim, as JSON, for the v4 test to insert.

$dbPath = $argv[1];
$outPath = $argv[2];
$viewerPassword = $argv[3] ?? 'viewer-password';

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);

$now = '2026-06-15 09:00:00';

$stmt = $db->prepare("INSERT INTO users (username, username_key, password_hash, role, created_at, last_login_at, session_epoch)
    VALUES ('viewer', 'viewer', ?, 'viewer', ?, NULL, '')");
$stmt->bindValue(1, password_hash($viewerPassword, PASSWORD_DEFAULT));
$stmt->bindValue(2, $now);
$stmt->execute();

$dump = static function (string $sql) use ($db): array {
    $q = $db->query($sql);
    $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $rows[] = $r;
    }

    return $rows;
};

$state = [
    'roles' => $dump('SELECT role_key, name, perms, builtin FROM roles ORDER BY role_key'),
    // `password_hash` is NOT dumped: the replay hashes its own password, as every other fixture does.
    'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
    'saved_filters' => $dump('SELECT id, name, name_key, query, sort_key, created_at FROM saved_filters ORDER BY id'),
];

file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'state: ' . count($state['users']) . ' users, ' . count($state['saved_filters']) . " saved filters\n";
