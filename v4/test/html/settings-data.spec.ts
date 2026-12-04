// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `/settings/data` (plan §5 Phase 2 S2.1d-b, D320-D326): v3's own page, in `php-html.json`'s
// `settingsData`, produced by `v4/scripts/gen-html-fixtures.sh` — the real app, migrated, seeded,
// served by `php -S`, consent given and signed in as the admin. Not transcribed: the script captured
// the bytes, and it is the script that must be able to capture them again.
//
// The page is UN-ROUTED in this slice (`settings/data` and the four rows around it still answer 501 —
// `test/http/settings-export.spec.ts` proves that through the router), so this file calls
// `sectionPage()` itself: the controller's own entry point, minus the HTTP.
//
// One value is normalised on both sides, and only one (D326): the session's CSRF token, which the
// fixture stores as `<csrf>` and this render is given as `TOKEN`. No timestamp renders on the page, so
// nothing else could differ between two runs.
//
// What the fixture does NOT pin, and this file asserts as shape: the toast table (`TOASTS` is 19
// entries, one sentence quoted below), the section's own title and body class, and the two form
// attributes that carry no meaning in a byte comparison of one state (`id`/`class` on the import
// form) — they are in the bytes too, but the failure message of a shape assertion says what broke.

import { describe, expect, it } from "vitest";
import { sectionPage } from "../../src/control-panel/pages";
import { TOASTS } from "../../src/control-panel/toasts";
import type { SettingValue } from "../../src/db/settings-schema";
import type { MenuViewer } from "../../src/html/menu";
import type { PageSettings } from "../../src/html/page";
import type { AppConfig } from "../../src/platform/config";
import { CONFIG_DEFAULTS } from "../../src/platform/config";
import { SettingsSchema } from "../../src/settings/schema";
import { TIMEZONES } from "../../src/settings/timezones";
import fixtureJson from "../fixtures/php-html.json";
import { TEST_PAGE } from "../helpers/page";

const fixture = fixtureJson as unknown as {
	readonly php: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly settings: Readonly<Record<string, SettingValue>>;
	readonly pages: Readonly<
		Record<string, { readonly contentType: string; readonly cacheControl: string; readonly body: string }>
	>;
};

const PAGE = fixture.pages.settingsData;
if (PAGE === undefined) {
	throw new Error("php-html.json carries no settingsData page");
}

/** The fixture's normalisation: `<csrf>` where the session's token was. */
const TOKEN = "TOKEN";
const expected = PAGE.body.split("<csrf>").join(TOKEN);

/** The page the capture rendered: the recorded settings, the admin viewer, and the session's token. */
const page: PageSettings = {
	...TEST_PAGE,
	appName: String(fixture.settings.app_name ?? ""),
	tagline: String(fixture.settings.app_tagline ?? ""),
	theme: String(fixture.settings.theme_default ?? "auto"),
	accent: String(fixture.settings.accent ?? ""),
	csrf: TOKEN,
	requestUri: "/settings/data",
	// The capture gave consent before signing in, so no notice is in the bytes (D326).
	consent: true,
};

/** The capture's viewer: the seeded admin, whose `bodyClasses()` is empty. */
const viewer: MenuViewer = {
	username: "admin",
	role: "admin",
	roleName: "Admin",
	guest: false,
	anon: false,
	allows: () => true,
};

const deps = {
	schema: new SettingsSchema(),
	values: fixture.settings,
	config: CONFIG_DEFAULTS as AppConfig,
	page,
	viewer,
	timezones: TIMEZONES,
	publicBase: "",
};

const render = (): string => sectionPage(deps, "data");

describe("/settings/data is the page v3 renders", () => {
	it("prints v3's bytes, captured from the running app", () => {
		expect(render()).toBe(expected);
	});

	it("carries the same headers and the same shell as the capture", () => {
		expect(PAGE.contentType).toBe("text/html; charset=UTF-8");
		expect(PAGE.cacheControl).toBe("no-store");
		const html = render();
		// `$label . ' · Settings'`, then `Page::start()`'s `' · ' . $name`; `e()` escapes the `&`.
		expect(html).toContain("<title>Backup &amp; data · Settings · Apotheke</title>");
		expect(html).toContain('<body class="page-settings">');
		expect(html).toContain('<h1 class="title-sm">Backup &amp; data</h1>');
		expect(html).toContain('<a class="btn btn-ghost btn-round" href="/settings" aria-label="Back">');
	});
});

describe("the page's own shape", () => {
	it("prints the export link with `download`, and the import form with both its id and class", () => {
		const html = render();
		expect(html).toContain('<a class="btn btn-wide" href="/settings/export.json" id="d-export" download>');
		expect(html).toContain(
			'<form method="post" action="/settings/import" enctype="multipart/form-data" class="setform" id="import-form">',
		);
		expect(html).toContain(
			'<input type="file" name="file" id="import-file" accept="application/json,.json" required>',
		);
		expect(html).toContain('<button class="btn btn-primary btn-wide" id="import-go">');
	});

	it("prints the session's token in the meta tag and in every form that posts", () => {
		const html = render();
		// The shell's meta tag, the menu's theme and logout forms, the save form, the reset form and
		// the import form: v3 prints the same token in all six.
		expect(html.split('value="TOKEN"').length - 1).toBe(5);
		expect(html).toContain('<meta name="csrf" content="TOKEN">');
	});

	it("prints the field form and the reset form the section owns", () => {
		const html = render();
		expect(html).toContain(
			'<form method="post" action="/settings/data" class="setform" id="setform" novalidate>',
		);
		expect(html).toContain(
			'<form method="post" action="/settings/data/reset" class="set-reset" data-confirm="Reset “Backup &amp; data” to the defaults from config.php?">',
		);
		// `field()`'s bool arm: the hidden 0 before the checked box, and the default beside it.
		expect(html).toContain(
			'<input type="hidden" name="import_create_missing" value="0"><input type="checkbox" role="switch" name="import_create_missing" id="s-import_create_missing" value="1" checked',
		);
		expect(html).toContain('<small class="field-def">Default: on</small>');
	});

	it("prints the toast after the section when one is asked for", () => {
		const html = sectionPage(deps, "data", { toast: TOASTS.saved ?? "" });
		expect(html).toContain('</main>\n<div class="toast" role="status">Settings saved</div>');
	});

	it("prints the notes and the error box the controller passes", () => {
		const html = sectionPage(deps, "data", {
			errors: { _: "That is not an Apotheke settings file." },
			notes: ["Skipped app_name: Enter a name."],
		});
		expect(html).toContain(
			'<div class="err" role="alert" id="set-errors">Please check the highlighted field. That is not an Apotheke settings file.</div>',
		);
		expect(html).toContain('<p class="warnbox" role="status"><svg class="i"');
		expect(html).toContain("<span>Skipped app_name: Enter a name.</span></p>");
	});
});

describe("the toast table", () => {
	it("is v3's nineteen entries", () => {
		expect(Object.keys(TOASTS)).toHaveLength(19);
	});

	it("keeps v3's two spellings: `saved` without a full stop, its token variant with one", () => {
		expect(TOASTS.saved).toBe("Settings saved");
		expect(TOASTS["saved-token-cleared"]).toBe(
			"Settings saved. The token was cleared because the service address changed: enter it again.",
		);
	});
});

describe("the sections whose extras are not ported", () => {
	it("refuses them by name rather than printing a page without its card", () => {
		// `appearance` left this list in S2.1d-e-b (D364), `items` in S2.1d-e-c (D374) and `system` in
		// S2.1d-e-d (D387): their cards are drawn there, and `settings-appearance.spec.ts`,
		// `settings-items.spec.ts` and `settings-system.spec.ts` compare those pages to v3's captures.
		for (const section of ["autofill", "security"]) {
			expect(() => sectionPage(deps, section)).toThrow(/is not ported here yet/);
		}
	});
});
