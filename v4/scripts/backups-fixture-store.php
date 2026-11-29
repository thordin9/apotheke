<?php

declare(strict_types=1);

/**
 * The backup half of `gen-backups-fixture.sh` (plan §5 Phase 5 S1, D210): real backups, made by v3's
 * own `StoredBackups::store()` in the data directory a migrated and seeded install uses.
 *
 *     php backups-fixture-store.php store <kind> <by> <part-bytes|0>
 *     php backups-fixture-store.php keep                     # `uploads.restore_keep_backups`
 *     php backups-fixture-store.php part <id> <n>            # remove one part, by hand
 *     php backups-fixture-store.php bad-manifest <id>        # rewrite a manifest's part list
 *     php backups-fixture-store.php role <key> <perms-json>  # a custom role, as the panel stores one
 *     php backups-fixture-store.php user <name> <role>       # an account whose password is APP_PASSWORD
 *     php backups-fixture-store.php catalog                  # a small catalogue, and its files on disk
 *     php backups-fixture-store.php describe <id>            # what v3's ZipArchive reads back out of one
 *
 * Why a script and not the CLI's `apotheke:backup`: that writes a zip to a file this side of the
 * store, and the thing this slice reads is the *stored* layout — `backups/<id>/part-NNNNN` beside
 * `manifest.json`. `store()` is the only thing that produces it, so the fixture asks `store()`.
 *
 * It boots CodeIgniter's console path rather than reaching into the database, because `store()` takes
 * the same services a restore does (the ZIP writer, the settings, the storage backend). The clock is
 * `APOTHEKE_CLOCK`, which v3's `Clock` reads on every call, so a capture that pins it gets the same
 * `id` time and the same zip bytes twice.
 *
 * The two hand-made verbs exist for the read rules that need a state v3 would never write: a part
 * that went missing (the 410 `bytes()` names) and a manifest whose part list does not describe its
 * parts (which `get()` must refuse to read). They edit what `store()` wrote; they never author a
 * backup.
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';
require $root . '/app/Config/Paths.php';
$paths = new Config\Paths();
require $paths->systemDirectory . '/Boot.php';
defined('ENVIRONMENT') || define('ENVIRONMENT', 'production');
CodeIgniter\Boot::bootConsole($paths);

$verb = $argv[1] ?? '';
$config = \Config\Services::apothekeConfig();
$values = $config->values();
$keep = (int) $values['uploads']['restore_keep_backups'];

switch ($verb) {
    case 'keep':
        echo $keep, "\n";
        break;

    case 'store':
        $kind = (string) ($argv[2] ?? \Apotheke\Backup\StoredBackups::KIND_PRE_RESTORE);
        $by = ($argv[3] ?? '') === '' ? null : (string) $argv[3];
        $partBytes = (int) ($argv[4] ?? 0);
        [$data] = \Apotheke\Core\Storage\StorageFactory::forApotheke($values);
        $stored = new \Apotheke\Backup\StoredBackups(
            $data,
            \Config\Services::backups(false),
            new \Apotheke\Core\Libraries\Clock(),
            $keep,
            $partBytes > 0 ? $partBytes : \Apotheke\Backup\StoredBackups::PART_BYTES,
        );
        echo json_encode($stored->store($kind, $by), JSON_UNESCAPED_SLASHES), "\n";
        break;

    case 'part':
        $id = (string) ($argv[2] ?? '');
        $n = (int) ($argv[3] ?? 0);
        $path = $values['data_dir'] . '/backups/' . $id . '/part-' . sprintf('%05d', $n);
        if (!is_file($path) || !unlink($path)) {
            fwrite(STDERR, "no such part: $path\n");
            exit(1);
        }
        echo "removed part-$n of $id\n";
        break;

    case 'role':
        $key = (string) ($argv[2] ?? '');
        $perms = (string) ($argv[3] ?? '[]');
        $db = new SQLite3($values['data_dir'] . '/catalog.sqlite');
        $db->busyTimeout(5000);
        $statement = $db->prepare(
            "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (:key, :name, :perms, 0, '2026-01-01 00:00:00')
             ON CONFLICT(role_key) DO UPDATE SET perms = excluded.perms"
        );
        $statement->bindValue(':key', $key);
        $statement->bindValue(':name', ucfirst($key));
        $statement->bindValue(':perms', $perms);
        $statement->execute();
        echo "role $key = $perms\n";
        break;

    case 'user':
        $name = (string) ($argv[2] ?? '');
        $role = (string) ($argv[3] ?? 'viewer');
        $password = (string) getenv('APP_PASSWORD');
        if ($password === '') {
            fwrite(STDERR, "APP_PASSWORD is not set\n");
            exit(2);
        }
        $db = new SQLite3($values['data_dir'] . '/catalog.sqlite');
        $db->busyTimeout(5000);
        $statement = $db->prepare(
            'INSERT INTO users (username, username_key, password_hash, role, created_at, status, session_epoch)
             VALUES (:username, :key, :hash, :role, \'2026-01-01 00:00:00\', \'active\', \'\')'
        );
        $statement->bindValue(':username', $name);
        $statement->bindValue(':key', \Apotheke\Auth\UserRepository::key($name));
        $statement->bindValue(':hash', password_hash($password, PASSWORD_DEFAULT));
        $statement->bindValue(':role', $role);
        $statement->execute();
        echo "user $name is $role\n";
        break;

    case 'catalog':
        // S2's oracle: a catalogue small enough to read and wide enough to reach every branch of the
        // zip — a photo with a thumbnail, one without, a kept original, an attachment, a tag, a
        // stocktake — plus the file bytes themselves. Everything is fixed: ids, timestamps, names,
        // and the row values include a slash, a quote and non-ASCII text, because the dump's JSON is
        // compared against v4's and an escaping difference has to show.
        $db = new SQLite3($values['data_dir'] . '/catalog.sqlite');
        $db->busyTimeout(5000);
        $stamp = '2026-01-02 03:04:05';
        $db->exec("INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES
            (1, 'camping', 'camping', 'camping', '$stamp'),
            (2, 'kitchen', 'kitchen', 'kitchen', '$stamp')");
        $db->exec("INSERT INTO items (id, name, location_id, quantity, notes, image, search, created_at, updated_at, category_id, sort_key, value_cents, favourite) VALUES
            (1, 'Tent', 1, 2, 'A/B \"quoted\" caf\u{e9} \u{2014} \u{fc}n\u{ef}code', NULL, 'tent', '$stamp', '$stamp', 1, 'tent', 12900, 1),
            (2, 'Stove', 2, 1, '', NULL, 'stove', '$stamp', '$stamp', 2, 'stove', 4500, 0),
            (3, 'Mug', 1, 6, 'two chipped', '00112233445566778899aabbccddeeff.jpg', 'mug', '$stamp', '$stamp', 3, 'mug', 350, 0)");
        $db->exec("INSERT INTO item_photos (id, item_id, file, position, created_at, version, edited_at) VALUES
            (1, 1, 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg', 0, '$stamp', 1, '$stamp'),
            (2, 3, '00112233445566778899aabbccddeeff.jpg', 0, '$stamp', 1, '$stamp')");
        $db->exec("INSERT INTO item_tags (item_id, tag_id) VALUES (1, 1), (1, 2), (3, 2)");
        $db->exec("INSERT INTO item_attachments (id, item_id, file, name, mime, size, created_at) VALUES
            (1, 1, 'fedcba9876543210fedcba9876543210.pdf', 'Manual.pdf', 'application/pdf', 12, '$stamp')");
        $db->exec("INSERT INTO activity (id, item_id, item_name, action, details, created_at, actor) VALUES
            (1, 1, 'Tent', 'add', '', '$stamp', 'ada'),
            (2, 1, 'Tent', 'edit', 'quantity 1 \u{2192} 2', '$stamp', 'ada')");
        $db->exec("INSERT INTO saved_filters (id, name, name_key, query, sort_key, created_at) VALUES
            (1, 'Camping gear', 'camping gear', 'tag:camping', 'camping gear', '$stamp')");
        $db->exec("INSERT INTO stocktakes (id, location_id, location_name, status, started_at, finished_at, moves_applied, summary) VALUES
            (1, 1, 'Garage', 'done', '$stamp', '$stamp', 1, '{\"checked\":2,\"missing\":0}')");
        $db->exec("INSERT INTO stocktake_lines (id, stocktake_id, item_id, item_name, expected, home_location_id, home_location, found, found_at, moved) VALUES
            (1, 1, 1, 'Tent', 2, 1, 'Garage', 2, '$stamp', 0),
            (2, 1, 3, 'Mug', 6, 1, 'Garage', 5, '$stamp', 1)");

        // The bytes a catalogue names: one photo with a thumbnail, one without, one attachment, and
        // one kept original behind its map entry.
        $dir = $values['data_dir'];
        foreach (['images', 'thumbs', 'files', 'originals/map', 'tmp'] as $sub) {
            @mkdir($dir . '/' . $sub, 0770, true);
        }
        $photo1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg';
        $photo2 = '00112233445566778899aabbccddeeff.jpg';
        $original = str_repeat('0123456789abcdef', 4) . '.heic';
        file_put_contents($dir . '/images/' . $photo1, "\xFF\xD8\xFF\xE0" . str_repeat('p1', 40));
        file_put_contents($dir . '/thumbs/' . $photo1, "\xFF\xD8\xFF\xE0" . str_repeat('t1', 8));
        file_put_contents($dir . '/images/' . $photo2, "\xFF\xD8\xFF\xE0" . str_repeat('p2', 12));
        file_put_contents($dir . '/files/fedcba9876543210fedcba9876543210.pdf', "%PDF-1.4 fixture\n");
        file_put_contents($dir . '/originals/' . $original, str_repeat('ORIGINAL', 3));
        file_put_contents($dir . '/originals/map/' . substr($photo1, 0, 32), $original . "\n");
        echo "catalog seeded\n";
        break;

    case 'describe':
        // What v3 itself reads back out of a stored backup: its ZipArchive over the parts, entry by
        // entry — the names in the order the zip holds them, each one's crc32, sizes and compression
        // method — and `backup.json` decoded to the facts that are structure rather than bytes: the
        // top-level keys in order, the schema it names, and the row count per table. Plus the rows
        // the database held, so a reader can seed the same catalogue and compare like with like.
        $id = (string) ($argv[2] ?? '');
        $dir = $values['data_dir'] . '/backups/' . $id;
        $files = glob($dir . '/part-*') ?: [];
        sort($files, SORT_STRING);
        if ($files === []) {
            fwrite(STDERR, "no parts under $dir\n");
            exit(1);
        }
        $bytes = '';
        foreach ($files as $part) {
            $bytes .= (string) file_get_contents($part);
        }
        $tmp = tempnam(sys_get_temp_dir(), 'apotheke-describe-') . '.zip';
        file_put_contents($tmp, $bytes);
        $zip = new ZipArchive();
        if ($zip->open($tmp) !== true) {
            fwrite(STDERR, "v3's ZipArchive cannot open the backup it wrote\n");
            exit(1);
        }
        $entries = [];
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $stat = $zip->statIndex($i);
            $entries[] = [
                'name' => (string) $stat['name'],
                'size' => (int) $stat['size'],
                'compressed' => (int) $stat['comp_size'],
                'crc' => (int) $stat['crc'],
                'method' => (int) $stat['comp_method'],
            ];
        }
        $document = (string) $zip->getFromName('backup.json');
        $zip->close();
        @unlink($tmp);
        if ($document === '') {
            fwrite(STDERR, "no backup.json in $id\n");
            exit(1);
        }
        $doc = json_decode($document, true, 512, JSON_THROW_ON_ERROR);

        $db = new SQLite3($values['data_dir'] . '/catalog.sqlite');
        $db->busyTimeout(5000);
        $seed = [];
        foreach (['locations', 'categories', 'tags', 'items', 'item_photos', 'item_tags', 'item_attachments', 'app_settings', 'activity', 'saved_filters', 'stocktakes', 'stocktake_lines'] as $table) {
            $rows = [];
            $result = $db->query('SELECT * FROM ' . $table);
            while (($row = $result->fetchArray(SQLITE3_ASSOC)) !== false) {
                $rows[] = $row;
            }
            $seed[$table] = $rows;
        }
        // The settings table is not one a backup carries as rows — it travels as the `settings`
        // member — but the test seeds it, so the captured member is reproducible from captured data.
        $settingsRows = [];
        $result = $db->query('SELECT name, value FROM settings ORDER BY name');
        while (($row = $result->fetchArray(SQLITE3_ASSOC)) !== false) {
            $settingsRows[] = $row;
        }

        echo json_encode([
            'id' => $id,
            'bytes' => strlen($bytes),
            'sha256' => hash('sha256', $bytes),
            'entries' => $entries,
            'backup' => [
                'bytes' => strlen($document),
                'sha256' => hash('sha256', $document),
                'keys' => array_keys($doc),
                'format' => $doc['format'] ?? null,
                'version' => $doc['version'] ?? null,
                'app' => $doc['app'] ?? null,
                'driver' => $doc['driver'] ?? null,
                'schema' => $doc['schema'] ?? null,
                'tables' => array_map(static fn (array $t): int => count($t['rows']), $doc['tables'] ?? []),
                'settings_keys' => array_keys($doc['settings'] ?? []),
                'settings' => $doc['settings'] ?? [],
            ],
            // What the kept originals look like on v3's disk: the map entries beside the files. The
            // zip holds the files; this is what says which served photo has which kept original.
            'originals_map' => (static function (string $dir): array {
                $out = [];
                foreach (glob($dir . '/originals/map/*') ?: [] as $file) {
                    $out[basename($file)] = (string) file_get_contents($file);
                }
                ksort($out, SORT_STRING);
                return $out;
            })($values['data_dir']),
            'seed' => $seed,
            'settings_rows' => $settingsRows,
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
        break;

    case 'bad-manifest':
        $id = (string) ($argv[2] ?? '');
        $path = $values['data_dir'] . '/backups/' . $id . '/manifest.json';
        $raw = is_file($path) ? json_decode((string) file_get_contents($path), true) : null;
        if (!is_array($raw) || !isset($raw['files'][0])) {
            fwrite(STDERR, "no manifest to edit: $path\n");
            exit(1);
        }
        // One entry per part is required; naming the second part twice is not.
        $raw['files'][0]['key'] = 'part-00002';
        file_put_contents($path, (string) json_encode($raw, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        echo "rewrote the part list of $id\n";
        break;

    default:
        fwrite(STDERR, "usage: backups-fixture-store.php keep | store <kind> <by> <part-bytes> | part <id> <n> | bad-manifest <id> | role <key> <perms-json> | user <name> <role> | catalog | describe <id>\n");
        exit(2);
}
