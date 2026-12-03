<?php

declare(strict_types=1);

/**
 * The database half of `gen-backup-page-fixture.sh` (plan §5 Phase 5 S6b.3, D275): the states the
 * four captured `/backup` pages are asked from, and the one page that cannot be captured over HTTP.
 *
 *     php backup-page-state.php empty      # no catalogue rows: every count the page prints is 0
 *     php backup-page-state.php one        # one item, one photo row whose file is NOT on disk
 *     php backup-page-state.php two        # a second item, so "Now" differs from "In backup"
 *     php backup-page-state.php counts     # {table: n} the way Backups::counts() reads them
 *     php backup-page-state.php hosted     # BackupView's <main> fragment with $hosted = true
 *
 * Why `hosted` is a fragment and not an HTTP capture: `Restorer::hosted()` is
 * `Writes::onD1($this->db)` (`modules/Backup/Restorer.php:181-184`), and the capture box has the
 * SQLite driver, not D1. The page is therefore rendered here with the same `Page` stub
 * `gen-security-fixture.php` uses, and the fixture says which state came from which route. Every
 * other state is v3's own HTTP answer.
 *
 * `one` names a photo file in `item_photos` that `Backups::create()` cannot find, which is exactly
 * how `Restorer::inspect()` comes to print `Photo <f> is missing from the archive.` — the warning the
 * preview state is captured for.
 */

namespace Apotheke\Layout {

    /** The five `Page` methods `BackupView::page()` calls, with the shell left out. */
    final class Page
    {
        public function start(string $title, string $bodyClass = ''): string
        {
            return '';
        }

        public function csrf(): string
        {
            return 'TOKEN';
        }

        public function end(): string
        {
            return '';
        }

        public static function e(?string $s): string
        {
            return htmlspecialchars((string)$s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        }
    }
}

namespace {

    $root = dirname(__DIR__, 2);
    $verb = $argv[1] ?? '';

    if ($verb === 'hosted') {
        require $root . '/vendor/autoload.php';
        require $root . '/modules/Layout/Icons.php';
        require $root . '/modules/Activity/Views/ActivityView.php';
        require $root . '/modules/Backup/Backups.php';
        require $root . '/modules/Backup/Views/BackupView.php';

        $page = new \Apotheke\Layout\Page();
        $activity = new \Apotheke\Activity\Views\ActivityView($page, '€', 'H:i', 'Europe/Athens');
        $view = new \Apotheke\Backup\Views\BackupView($page, $activity);
        $counts = ['items' => 0, 'locations' => 0, 'categories' => 0, 'tags' => 0, 'item_photos' => 0, 'activity' => 0, 'stocktakes' => 0];
        $html = $view->page($counts, null, null, null, true, [], true, true, true);
        $start = strpos($html, '<main');
        $end = strpos($html, '</main>');
        echo substr($html, $start, $end + 7 - $start), "\n";
        exit(0);
    }

    $dataDir = (string) getenv('DATA_DIR');
    if ($dataDir === '') {
        fwrite(STDERR, "DATA_DIR is not set\n");
        exit(2);
    }

    $open = static function () use ($dataDir): SQLite3 {
        $db = new SQLite3($dataDir . '/catalog.sqlite');
        $db->busyTimeout(5000);

        return $db;
    };

    /** `Backups::tables()`, in foreign-key order, children first for the delete. */
    $tables = ['item_photos', 'item_tags', 'item_attachments', 'app_settings', 'activity', 'saved_filters', 'stocktake_lines', 'stocktakes', 'items', 'tags', 'categories', 'locations'];

    $now = (string) getenv('APOTHEKE_CLOCK');

    switch ($verb) {
        case 'empty':
            $db = $open();
            foreach ($tables as $t) {
                $db->exec("DELETE FROM $t");
            }
            echo "empty\n";
            break;

        case 'one':
            $db = $open();
            $db->exec("INSERT INTO locations(name, name_key, is_default, created_at, sort_key) VALUES ('Shelf', 'shelf', 0, '$now', 'shelf')");
            $db->exec("INSERT INTO categories(name, name_key, is_default, created_at, sort_key) VALUES ('Meds', 'meds', 0, '$now', 'meds')");
            $db->exec("INSERT INTO items(name, location_id, quantity, notes, search, created_at, updated_at, category_id, sort_key) VALUES ('Aspirin', 1, 3, '', 'aspirin', '$now', '$now', 1, 'aspirin')");
            // The file this row names is not on disk: `create()` writes the rows, not the bytes, and
            // `inspect()` warns about exactly this.
            $db->exec("INSERT INTO item_photos(item_id, file, position, created_at) VALUES (1, 'ffffffffffffffffffffffffffffffff.jpg', 0, '$now')");
            echo "one\n";
            break;

        case 'two':
            $db = $open();
            $db->exec("INSERT INTO items(name, quantity, notes, search, created_at, updated_at, sort_key) VALUES ('Ibuprofen', 1, '', 'ibuprofen', '$now', '$now', 'ibuprofen')");
            echo "two\n";
            break;

        case 'counts':
            $db = $open();
            $out = [];
            foreach (array_reverse($tables) as $t) {
                $out[$t] = (int) $db->querySingle("SELECT COUNT(*) FROM $t");
            }
            echo json_encode($out, JSON_UNESCAPED_SLASHES), "\n";
            break;

        default:
            fwrite(STDERR, "unknown verb: $verb\n");
            exit(2);
    }
}
