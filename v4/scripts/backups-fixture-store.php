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
        fwrite(STDERR, "usage: backups-fixture-store.php keep | store <kind> <by> <part-bytes> | part <id> <n> | bad-manifest <id> | role <key> <perms-json> | user <name> <role>\n");
        exit(2);
}
