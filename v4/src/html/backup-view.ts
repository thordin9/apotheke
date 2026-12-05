// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `BackupView::page()` (plan §5 Phase 5 S6b.3, D275): `modules/Backup/Views/BackupView.php:73-142`,
// ported line for line, including the whitespace PHP's `?>` leaves behind (a `?>` swallows the
// newline after it, so three conditional lines' indentation adds up to the six spaces before each
// section). `test/fixtures/php-backup.json` holds v3's own four pages and the golden test compares
// this render with them byte for byte, so a changed space run is a red test rather than a matter of
// taste.
//
// The shell is not re-implemented here: `pageStart()`/`pageEnd()` are `page.ts`'s, pinned by the
// login golden test. The header is v3's own markup — the backup page prints a plain header with a
// `data-back` link and NO menu, unlike `Page::simpleHeader()`, so it is written out rather than
// reused from `menu.ts`.
//
// Three v3 values are passed in because they are settings, not view data: the zone and the
// `time_format` a stored UTC timestamp is printed in (`ActivityView::time()`), and the CSRF token.
// `formatTime` is the port `SecurityView` already uses — the two views print a time the same way.

import { e } from "./escape";
import { icon } from "./icons";
import { type PageSettings, pageEnd, pageStart } from "./page";
import { formatTime } from "./security-view";

/** `BackupView::LABELS`, in the order the table prints them. */
const LABELS: Readonly<Record<string, string>> = {
	items: "Items",
	locations: "Locations",
	categories: "Categories",
	tags: "Tags",
	item_photos: "Photos",
	activity: "History entries",
	stocktakes: "Stocktakes",
};

/** `BackupView::driverLabel()`: the database a backup was made on; an unknown name reads as SQLite. */
export const driverLabel = (driver: string): string =>
	driver === "pgsql" ? "PostgreSQL" : driver === "d1" ? "hosted database" : "SQLite";

/** `BackupView::size()`: whole KB (at least 1) or one decimal of MB. */
export const size = (bytes: number): string =>
	bytes >= 1_048_576
		? `${Math.round((bytes / 1_048_576) * 10) / 10} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** `Backups::summaryText()`: the five counts the preview's sentence names, then the photos. */
export const summaryText = (counts: Readonly<Record<string, number>>, photos: number): string => {
	const labels: readonly (readonly [string, string])[] = [
		["items", "items"],
		["locations", "locations"],
		["categories", "categories"],
		["tags", "tags"],
		["activity", "history entries"],
	];
	const parts: string[] = [];
	for (const [table, label] of labels) {
		if (Object.hasOwn(counts, table)) {
			parts.push(`${counts[table] ?? 0} ${label}`);
		}
	}
	parts.push(`${photos} photos`);
	return parts.join(", ");
};

/** `BackupView::tableRows()`: the catalogue rows both maps know about, `Now` and (in a preview) the archive's. */
const tableRows = (
	current: Readonly<Record<string, number>>,
	incoming: Readonly<Record<string, number>> | null = null,
): string => {
	let out =
		'<table class="btable"><thead><tr><th scope="col"></th><th scope="col">Now</th>' +
		(incoming === null ? "" : '<th scope="col">In backup</th>') +
		"</tr></thead><tbody>";
	for (const [table, label] of Object.entries(LABELS)) {
		if (!Object.hasOwn(current, table) && !(incoming !== null && Object.hasOwn(incoming, table))) {
			continue;
		}
		out +=
			`<tr><th scope="row">${label}</th><td>${current[table] ?? 0}</td>` +
			(incoming === null ? "" : `<td data-t="${table}"><b>${incoming[table] ?? 0}</b></td>`) +
			"</tr>";
	}
	return `${out}</tbody></table>`;
};

/** The dry run `POST /backup/restore` renders: `Restorer::open()`'s answer plus the upload's id. */
export interface BackupPreview {
	/** v3's `token` field; v4 carries S3a's upload id (D275). */
	readonly id: string;
	readonly tables: Readonly<Record<string, number>>;
	readonly photos: number;
	readonly created_at: string;
	readonly driver: string;
	readonly warnings: readonly string[];
}

/** One kept backup, as the list prints it. */
export interface KeptBackup {
	readonly id: string;
	readonly created_at: string;
	readonly size: number;
	readonly by: string | null;
}

/**
 * `BackupView::page()`'s arguments. `error` is a sentence above everything; `preview` the dry run;
 * `toast` the `?restored=` message; `restore`/`download` the two permissions' sections; `settings`
 * whether a restore puts the backup's settings back (the note prints only when it does not).
 */
export interface BackupView {
	readonly counts: Readonly<Record<string, number>>;
	readonly error: string | null;
	readonly preview: BackupPreview | null;
	readonly toast: string | null;
	readonly hosted: boolean;
	readonly kept: readonly KeptBackup[];
	readonly restore: boolean;
	readonly settings: boolean;
	readonly download: boolean;
	readonly timezone: string;
	readonly timeFormat: string;
	/**
	 * The restore job `?job=<id>` names, while it is still running (S6b.3, v4-only: v3 restores inline
	 * and has no job). Absent on every state the fixture captured, so it changes no captured byte.
	 */
	readonly job?: { readonly id: number; readonly status: string } | null;
}

/** The four sentences v3 prints around a restore, verbatim. */
export const EXPIRED = "That restore has expired. Please choose the backup file again.";
export const TICK_BOX = "Tick the box to confirm that the whole catalog will be replaced for everyone.";
export const RESTORED = "Backup restored";
export const TOKEN_CLEARED =
	"Backup restored. The AI autofill token was cleared because the service address changed: enter it again under AI autofill.";

/** `BackupView::page()`: the whole document. */
export const backupPage = (settings: PageSettings, view: BackupView): string => {
	const head = pageStart(settings, "Backup & restore", "page-backup");
	const tok = e(settings.csrf);
	const at = (utc: string): string => formatTime(utc, view.timeFormat, view.timezone);

	// Lines 79-86: the header and `<main>`, literal.
	let out =
		head +
		'<header class="top top-simple">\n' +
		'  <div class="bar">\n' +
		`    <a class="btn btn-ghost btn-round" href="/" data-back aria-label="Back">${icon("back")}</a>\n` +
		'    <h1 class="title-sm">Backup &amp; restore</h1>\n' +
		'    <span class="spacer"></span>\n' +
		"  </div>\n" +
		"</header>\n" +
		'<main class="wrap narrow">\n';

	if (view.job !== undefined && view.job !== null) {
		out +=
			'  <section class="panel" id="restore-job" aria-labelledby="rj-title">\n' +
			'    <h2 id="rj-title">Restoring a backup…</h2>\n' +
			`    <p class="hint" id="restore-job-state">The restore is running (job ${view.job.id}, ${e(view.job.status)}). This page shows the result when it finishes.</p>\n` +
			"  </section>\n";
	}

	// Line 87: `  <?php if ($error !== null): ?><div …></div><?php endif; ?>`, and `?>` eats the newline.
	out += "  ";
	if (view.error !== null) {
		out += `<div class="err" role="alert" id="backup-err">${e(view.error)}</div>`;
	}

	// Line 88's own indent, then (if a preview) lines 89-105 followed by line 106's `  `.
	out += "  ";
	const preview = view.preview;
	if (preview !== null) {
		out +=
			'  <section class="panel panel-warn" id="restore-preview" aria-labelledby="rp-title">\n' +
			'    <h2 id="rp-title">Restore this backup?</h2>\n' +
			`    <p>Backup from <b>${e(preview.created_at !== "" ? at(preview.created_at) : "an unknown date")}</b> (${e(driverLabel(preview.driver))}), with <b>${e(summaryText(preview.tables, preview.photos))}</b>.</p>\n` +
			`    ${tableRows(view.counts, preview.tables)}` +
			"    ";
		for (const warning of preview.warnings) {
			out += `<p class="hint warn">\u26a0 ${e(warning)}</p>`;
		}
		out +=
			'    <p class="hint"><b>This replaces the whole catalog, for everyone who uses this installation.</b> The catalog as it is now is backed up first and kept on this page, so it can be downloaded again.</p>\n' +
			"    ";
		if (!view.settings) {
			out +=
				'<p class="hint" id="restore-no-settings">The backup\'s settings are not restored: that needs the Settings permission.</p>';
		}
		out +=
			'    <form method="post" action="/backup/restore/confirm" class="restore-confirm">\n' +
			`      <input type="hidden" name="csrf" value="${tok}">\n` +
			`      <input type="hidden" name="token" value="${e(preview.id)}">\n` +
			'      <label class="check check-ok"><input type="checkbox" name="confirm" value="1" required id="restore-ok"> Yes, replace the whole catalog for everyone with this backup</label>\n' +
			'      <div class="row-btns">\n' +
			'        <a class="btn" href="/backup">Cancel</a>\n' +
			'        <button class="btn btn-danger-solid" id="restore-go">Restore</button>\n' +
			"      </div>\n" +
			"    </form>\n" +
			"  </section>\n" +
			// Line 106's `  ` is the endif's own indent, and it is part of the branch body: PHP skips it
			// when the branch is not taken, which is why a page without a preview has two spaces fewer.
			"  ";
	}

	// Line 107's indent, then (if allowed) the download section.
	out += "  ";
	if (view.download) {
		out +=
			'  <section class="panel" aria-labelledby="bk-title">\n' +
			`    <h2 id="bk-title">${icon("download")} Download a backup</h2>\n` +
			`    <p class="hint">One zip file with the whole installation's catalog, not only yours: all items, locations, categories, tags${Object.hasOwn(view.counts, "activity") ? ", history" : ""} and photos. It works with both SQLite and PostgreSQL installs.</p>\n` +
			`    ${tableRows(view.counts)}` +
			`    <a class="btn btn-primary btn-block" href="/backup.zip" id="backup-dl" download>${icon("archive")} Download backup (.zip)</a>\n` +
			"  </section>\n" +
			"  ";
	}

	// Line 114's indent, then (if any) the kept list.
	out += "  ";
	if (view.kept.length > 0) {
		out +=
			'  <section class="panel" aria-labelledby="kb-title" id="kept-backups">\n' +
			`    <h2 id="kb-title">${icon("archive")} Kept backups</h2>\n` +
			'    <p class="hint">The whole catalog is backed up before each restore. Each backup is the whole installation\'s catalog; the newest are kept.</p>\n' +
			'    <ul class="kept-list">\n' +
			"      ";
		for (const kept of view.kept) {
			const by = kept.by === null ? "" : ` by ${e(kept.by)}`;
			out += `<li><a href="/api/v1/backups/${e(kept.id)}" download>${e(at(kept.created_at))}</a> <span class="hint">\u00b7 before a restore${by} \u00b7 ${e(size(kept.size))}</span></li>`;
		}
		out += "    </ul>\n" + "  </section>\n" + "  ";
	}

	// Line 124's indent, then (if allowed) the restore form.
	out += "  ";
	if (view.restore) {
		out +=
			'  <section class="panel" aria-labelledby="rs-title">\n' +
			`    <h2 id="rs-title">${icon("archive")} Restore from a backup</h2>\n` +
			'    <p class="hint">Choose an Apotheke backup zip. You\'ll see what it contains before anything changes.</p>\n' +
			'    <form method="post" action="/backup/restore" enctype="multipart/form-data" id="restore-form" class="restore-form">\n' +
			`      <input type="hidden" name="csrf" value="${tok}">\n` +
			'      <label class="btn btn-block filepick"><input type="file" name="backup" accept=".zip,application/zip" required id="restore-file" class="file"> <span id="restore-name">Choose backup file\u2026</span></label>\n' +
			'      <button class="btn btn-block" id="restore-check">Check backup</button>\n' +
			"    </form>\n" +
			"    ";
		// Line 133's indent prints whether or not the host has a shell; when it does not, line 135's
		// indent is inside the skipped block (the indent before `<?php endif;` is part of the body),
		// which is why the hosted page has six spaces before `</section>` and the other one also six.
		if (!view.hosted) {
			out +=
				'    <p class="hint">Large backups can also be restored on the server: <code>php bin/restore.php backup.zip</code>.</p>\n' +
				"    ";
		}
		out += "  </section>\n" + "  ";
	}
	out += "</main>\n";

	if (view.toast !== null) {
		out += `<div class="toast" role="status">${e(view.toast)}</div>`;
	}
	return out + pageEnd(settings);
};
