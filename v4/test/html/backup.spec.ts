// `/backup` (plan §5 Phase 5 S6b.3, D275): v3's page, its dry run and its expired-confirm answer,
// replayed against `test/fixtures/php-backup.json`.
//
// The oracle is four captures: three are v3's own HTTP answers (`scripts/gen-backup-page-fixture.sh`
// boots the app, signs in as admin, and captures `GET /backup`, `POST /backup/restore` and the 410 a
// confirm naming no upload answers); the fourth — `hosted` — is a `<main>` fragment rendered from
// `BackupView` with a `Page` stub, because `Restorer::hosted()` is `Writes::onD1()` and the capture
// box runs SQLite. The fixture stores which is which.
//
// Two values are normalised on both sides, and only these: the CSRF token (the fixture says
// `<csrf>`, the replay renders `TOKEN` and substitutes) and the restore upload's id (`<id>`; v4
// carries the upload's id where v3 carried a token — D275's protocol). Everything else is compared
// as bytes: the shell, the header without a menu, the whitespace run `?>` leaves, the formatted
// date, the numbers, the warning and the two toasts.

import { describe, expect, it } from "vitest";
import { type BackupView, backupPage, EXPIRED, RESTORED, TOKEN_CLEARED } from "../../src/html/backup-view";
import type { PageSettings } from "../../src/html/page";
import fixtureJson from "../fixtures/php-backup.json";

const fixture = fixtureJson as unknown as {
	readonly counts: {
		readonly empty: Readonly<Record<string, number>>;
		readonly preview: Readonly<Record<string, number>>;
	};
	readonly timezone: string;
	readonly timeFormat: string;
	readonly pages: Readonly<Record<string, { readonly status?: number; readonly body: string }>>;
};

/** The `PageSettings` the capture rendered with: the seeded app name and the consent cookie's absence of a notice. */
const settings: PageSettings = {
	appName: "Apotheke",
	tagline: "the storehouse for your stuff",
	theme: "auto",
	accent: "#5b3b8e",
	csrf: "TOKEN",
	requestUri: "/backup",
	consent: true,
	signInEnabled: true,
};

/** The token and the upload id, as the fixture normalised them. */
const normalise = (html: string): string =>
	html.split("TOKEN").join("<csrf>").split("&lt;id&gt;").join("<id>");

const view = (over: Partial<BackupView>): BackupView => ({
	counts: fixture.counts.empty,
	error: null,
	preview: null,
	toast: null,
	hosted: false,
	kept: [],
	restore: true,
	settings: true,
	download: true,
	timezone: fixture.timezone,
	timeFormat: fixture.timeFormat,
	...over,
});

describe("/backup is the page v3 renders", () => {
	it("prints the default page — download, restore, no kept backups — byte for byte", () => {
		const html = normalise(backupPage(settings, view({})));
		expect(html).toBe(fixture.pages.default?.body);
	});

	it("prints the dry run, with the archive's numbers beside the current ones and its warning", () => {
		const preview = {
			id: "<id>",
			tables: { items: 1, locations: 1, categories: 1, tags: 0, item_photos: 1, activity: 0, stocktakes: 0 },
			photos: 0,
			created_at: "2026-01-02 10:00:00",
			driver: "sqlite",
			warnings: ["Photo ffffffffffffffffffffffffffffffff.jpg is missing from the archive."],
		};
		const html = normalise(backupPage(settings, view({ preview, counts: fixture.counts.preview })));
		expect(html).toBe(fixture.pages.preview?.body);
	});

	it("prints the expired-confirm page with v3's sentence and the session's caching header", () => {
		const html = normalise(backupPage(settings, view({ error: EXPIRED, counts: fixture.counts.preview })));
		expect(html).toBe(fixture.pages.expired?.body);
		expect(fixture.pages.expired?.status).toBe(410);
	});

	it("omits the command-line hint on a hosted install", () => {
		const html = normalise(backupPage(settings, view({ hosted: true })));
		const start = html.indexOf("<main");
		const end = html.indexOf("</main>");
		expect(html.slice(start, end + "</main>".length)).toBe(fixture.pages.hosted?.body);
	});
});

describe("the page's own decisions", () => {
	it("hides the download section without `backup` and the restore section without `restore`", () => {
		const both = backupPage(settings, view({ download: false, restore: false }));
		expect(both).not.toContain('id="backup-dl"');
		expect(both).not.toContain('id="restore-form"');
		expect(both).toContain("</header>");
	});

	it("prints the settings note only when the backup's settings are NOT restored", () => {
		const preview = {
			id: "a".repeat(32),
			tables: { items: 0 },
			photos: 0,
			created_at: "",
			driver: "sqlite",
			warnings: [],
		};
		expect(backupPage(settings, view({ preview, settings: true }))).not.toContain("restore-no-settings");
		expect(backupPage(settings, view({ preview, settings: false }))).toContain(
			"The backup's settings are not restored: that needs the Settings permission.",
		);
	});

	it("lists a kept backup with its time, who made it and its size", () => {
		const html = backupPage(
			settings,
			view({
				kept: [{ id: "20260102-120000-aaaa", created_at: "2026-01-02 10:00:00", size: 2_048, by: "admin" }],
			}),
		);
		expect(html).toContain('<section class="panel" aria-labelledby="kb-title" id="kept-backups">');
		expect(html).toContain(
			'<li><a href="/api/v1/backups/20260102-120000-aaaa" download>2 Jan 2026, 12:00</a> <span class="hint">\u00b7 before a restore by admin \u00b7 2 KB</span></li>',
		);
	});

	it("prints v3's two toast sentences after `</main>`", () => {
		expect(backupPage(settings, view({ toast: RESTORED }))).toContain(
			'</main>\n<div class="toast" role="status">Backup restored</div>',
		);
		expect(backupPage(settings, view({ toast: TOKEN_CLEARED }))).toContain(
			"The AI autofill token was cleared because the service address changed",
		);
	});
});
