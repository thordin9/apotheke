#!/usr/bin/env node
// The golden HTML fixture's two halves: writing it and checking that it is still the oracle.
//
//   node scripts/fixtures.mjs write <capture-dir> <out.json> <repo-root> <php-version> <sources…>
//   node scripts/fixtures.mjs check <fixture.json> <repo-root>
//
// `write` is called by `gen-html-fixtures.sh`, which has already booted the PHP app and captured the
// answers into `<capture-dir>` (`login.html`, `login.headers`, …). It stores the bytes as they came,
// plus the SHA-256 of every source file the output depends on — nothing is normalised here, so the
// file is evidence rather than a claim.
//
// `check` needs no PHP: it recomputes the hashes of the sources the fixture lists and fails when one
// moved. That is the CI staleness check (the way `routes:check` works), and it is what makes
// "committed and regenerable" a property rather than an intention.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , mode, ...args] = process.argv;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers the fixture pins, in the fixture's own spelling. */
const PICKED = ["content-type", "cache-control", "allow", "pragma", "expires"];

const readHeaders = (path) => {
	const text = readFileSync(path, "utf8");
	const wanted = {};
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) {
			continue;
		}
		const name = line.slice(0, at).trim().toLowerCase();
		if (PICKED.includes(name)) {
			wanted[name] = line.slice(at + 1).trim();
		}
	}
	// The import POST's answer is `AuthPages::page()` without `no-store`: it copies PHP's own
	// session cache-limiter line, and PHP sends three more headers with it. The four are recorded
	// because the answer is compared byte for byte, headers included.
	const out = {
		contentType: wanted["content-type"] ?? "",
		cacheControl: wanted["cache-control"] ?? "",
	};
	for (const name of ["allow", "pragma", "expires"]) {
		const camel = name === "allow" ? "allow" : name;
		if (wanted[name] !== undefined) {
			out[camel] = wanted[name];
		}
	}
	return out;
};

/**
 * The one value the capture normalises (plan D326): the signed-in page prints the session's CSRF
 * token in its `<meta name="csrf">` and in four hidden fields, and a token differs on every run.
 * `gen-html-fixtures.sh` writes the token it saw to `csrf.txt`; every page is stored with `<csrf>` in
 * its place. Nothing else is touched — no stamp renders on these pages, so a regenerated fixture
 * differs only when v3's own bytes changed.
 */
const normalise = (dir, html) => {
	let token = "";
	try {
		token = readFileSync(join(dir, "csrf.txt"), "utf8");
	} catch {
		return html;
	}
	return token === "" ? html : html.split(token).join("<csrf>");
};

const write = ([dir, out, root, php, ...sources]) => {
	const page = (name) => {
		const headers = readHeaders(join(dir, `${name}.headers`));
		const body = normalise(dir, readFileSync(join(dir, `${name}.html`), "utf8"));
		return { ...headers, body };
	};
	const exported = page("settingsExport");
	const settings = JSON.parse(exported.body).settings;
	// The origin the section pages were served on: `general`'s `url` field prints `public_url('')`
	// as its placeholder, and with `public_url` empty that is the request's own base (D343).
	const publicBase = readFileSync(join(dir, "base.txt"), "utf8").trim();
	const values = (file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
	// The two import payloads the script posts, kept with their answers so the fixture says what was
	// uploaded rather than leaving it to the script's heredoc (plan S2.1d-c, D336).
	const payload = (file) => readFileSync(join(dir, file), "utf8");
	// The items page's two selects, as v3 rendered them: the option text is the location's `path` and
	// the category's `name`, so pairing it with the row the database holds is what records `path`
	// without computing it a second time (plan S2.1d-e-c, D374).
	const decode = (text) =>
		text
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&quot;/g, '"')
			.replace(/&#039;/g, "'")
			.replace(/&amp;/g, "&");
	const renderedOptions = (html, kind) => {
		const select = new RegExp(`<select name="default_${kind}"[^>]*>(.*?)</select>`, "s").exec(html);
		if (select === null) {
			throw new Error(`the items page has no default_${kind} select`);
		}
		const out = [];
		for (const m of select[1].matchAll(/<option value="([^"]*)"([^>]*)>(.*?)<\/option>/gs)) {
			if (m[1] !== "") {
				out.push({ id: Number(m[1]), text: decode(m[3]), selected: m[2].includes("selected") });
			}
		}
		return out;
	};
	// The rows the capture's own database held, in the page's rendered order, with the rendered label
	// as `path` — for a location that is `Garage › Shelf B`, for a category the name.
	const taxonomyOf = () => {
		const rowsRaw = values("taxonomy.json");
		const html = normalise(dir, readFileSync(join(dir, "settingsItems.html"), "utf8"));
		const out = {};
		for (const kind of ["location", "category"]) {
			const byId = new Map(rowsRaw[kind].map((row) => [row.id, row]));
			out[kind] = renderedOptions(html, kind).map((option) => {
				const row = byId.get(option.id);
				if (row === undefined) {
					throw new Error(`the page renders ${kind} ${option.id}, which the database does not hold`);
				}
				return { ...row, path: option.text, selected: option.selected };
			});
		}
		return out;
	};
	const fixture = {
		generatedBy: "v4/scripts/gen-html-fixtures.sh",
		php,
		// What the fixture is: the PHP app's own answers, captured with an empty data directory, no
		// cookies, and every asset's mtime pinned to 0 (see the script for why that is what makes the
		// `?v=` cache keys reproducible).
		note: "Raw output of the v3 app as the signed-in admin with consent given: GET /login (200), GET /nope (404), POST /settings (405); GET /settings (200, the section list) and GET /settings/data and POST /settings/import (200, accepted; 422, refused); GET /settings/{general,locale,list,limits,labels,uploads} at default; and, for general, the page ?done=saved after a save, ?done=reset after a reset, and the 422 a refused save answers; GET /settings/appearance at default and the page ?done=saved after a save of a non-default accent; GET /settings/items after one nested location was created through POST /locations, and the page ?done=saved after setting that location as the default and after clearing it; GET /settings/system at default and the two pages its empty save and reset redirect to. The only normalisation is the session's CSRF token, stored as <csrf> (see the script); no timestamp renders on any of these pages. `writes` also carries the two answers the followed POSTs cannot show: the 303 that carries the `Location`, and the 200 JSON a fetch form reads, each with every header but `date`, `set-cookie` and `transfer-encoding`.",
		// The environment the last page was rendered in, recorded because the shell composes its bytes
		// from it (plan D326): `app_name` reaches the document title, the theme/accent the head, the
		// viewer the menu. `settings` is v3's own GET /settings/export.json from the same server, taken
		// before the page — so v4's render is driven by these values and never by the recording box.
		environment: {
			signedIn: "admin",
			consent: "given",
			themeCookie: "none (theme_default applies)",
			settingsSource: "GET /settings/export.json, same server, before the page",
			seed: "spark apotheke:migrate, then spark apotheke:seed",
			assets: "every bundled asset's mtime pinned to 0",
			publicBase,
			// The `app/Config/ApothekeConfig.php` values that reach a page's bytes: the `timezone`
			// setting's `Default:` line (and the stored row, via the seed) is this one.
			appConfig: values("app-config.json"),
		},
		settings,
		// The taxonomy the items page prints (plan S2.1d-e-c, D374): every row it depends on, in the
		// page's own rendered order, with the row's `path` — the option's text — recorded next to the
		// database's columns. The seed is flat, so the nested `Garage › Shelf B` is the one row that
		// tells `path` from `name`; `selected` is the option the page marked at capture time.
		taxonomy: taxonomyOf(),
		// Named by file and by bytes: the two uploads behind the import pages below.
		imports: {
			accepted: { file: "import-ok.json", body: payload("import-ok.json") },
			refused: { file: "import-foreign.json", body: payload("import-foreign.json") },
		},
		// The three writes behind the two `general` state pages and the refused one (plan S2.1d-d): the
		// values the page's own form posted, recorded so the golden test submits what v3 submitted
		// rather than a value of its own choosing.
		//
		// `redirect` is the 303 itself, read without `-L` (plan S2.1d-g, D347): v3's `redirectTo()`
		// sets `Location` and nothing else, so the caching lines on it are whatever PHP's session
		// limiter had already sent. `fetch` is the other arm of the same method — the 200 JSON a form
		// the menu's script posts reads instead — on a save and on `POST /login`. Every header is kept
		// except `date`, `set-cookie` and `transfer-encoding`; the script says why.
		writes: {
			saved: {
				path: "/settings/general",
				values: values("save-values.json"),
				status: 303,
				location: "/settings/general?done=saved",
				redirect: values("save-redirect.json"),
			},
			reset: {
				path: "/settings/general/reset",
				status: 303,
				location: "/settings/general?done=reset",
				redirect: values("reset-redirect.json"),
			},
			refused: { path: "/settings/general", values: values("refused-values.json"), status: 422 },
			// The appearance section's one write (plan S2.1d-e-b, D364): a non-default accent, posted as
			// the page's own form posts its three fields.
			appearance: {
				path: "/settings/appearance",
				values: values("appearance-values.json"),
				status: 303,
				location: "/settings/appearance?done=saved",
				redirect: values("appearance-redirect.json"),
			},
			// The items section's two writes (plan S2.1d-e-c, D374): the six settings the page's form
			// carries, plus the default location — set to the nested row, then cleared. Both answers are
			// the same `?done=saved`: an unknown id or a non-digit would be ignored silently and still
			// answer this, which is the contract the spec pins.
			items: {
				set: {
					path: "/settings/items",
					values: values("items-values.json").set,
					status: 303,
					location: "/settings/items?done=saved",
					redirect: values("items-set-redirect.json"),
				},
				clear: {
					path: "/settings/items",
					values: values("items-values.json").clear,
					status: 303,
					location: "/settings/items?done=saved",
					redirect: values("items-clear-redirect.json"),
				},
			},
			// The system section's two POSTs (plan S2.1d-e-d, D387): the page has no form, so the
			// field set is empty and the answer is the redirect either way — that is the fact worth
			// recording. `fetch` is the second arm of the same `redirectTo()`, taken on this section
			// because a form-less page still has routes.
			system: {
				save: {
					path: "/settings/system",
					values: {},
					status: 303,
					location: "/settings/system?done=saved",
					redirect: values("system-save-redirect.json"),
				},
				reset: {
					path: "/settings/system/reset",
					status: 303,
					location: "/settings/system?done=reset",
					redirect: values("system-reset-redirect.json"),
				},
				fetch: { ...values("system-fetch.json"), body: payload("systemFetch.html") },
			},
			fetch: {
				save: { ...values("save-fetch.json"), body: payload("saveFetch.html") },
				login: { ...values("login-fetch.json"), body: payload("loginFetch.html") },
			},
		},
		sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
		pages: {
			login: page("login"),
			// The settings index (plan S2.1d-e-a, D358): `index()` `:31-34`, `home(null)`.
			settingsHome: page("settingsHome"),
			notFound: page("notFound"),
			methodNotAllowed: page("methodNotAllowed"),
			settingsData: page("settingsData"),
			importOk: page("importOk"),
			importRefused: page("importRefused"),
			// The seven plain sections at default, then `general` in its two post-write states and one
			// refused save (plan S2.1d-d, D343).
			settingsGeneral: page("settingsGeneral"),
			settingsLocale: page("settingsLocale"),
			settingsList: page("settingsList"),
			settingsLimits: page("settingsLimits"),
			settingsLabels: page("settingsLabels"),
			settingsUploads: page("settingsUploads"),
			settingsSaved: page("settingsSaved"),
			settingsReset: page("settingsReset"),
			settingsRefused: page("settingsRefused"),
			// The appearance section (plan S2.1d-e-b, D364): at default, then after the accent save.
			settingsAppearance: page("settingsAppearance"),
			// The items section (plan S2.1d-e-c, D374): at default (the nested location present, not
			// selected), after it was made the default, and after the default was cleared.
			settingsItems: page("settingsItems"),
			settingsItemsSaved: page("settingsItemsSaved"),
			settingsItemsCleared: page("settingsItemsCleared"),
			settingsAppearanceSaved: page("settingsAppearanceSaved"),
			// The system section (plan S2.1d-e-d, D387): at default, and the two `?done=` pages — a
			// page with no form that still carries a toast.
			settingsSystem: page("settingsSystem"),
			settingsSystemSaved: page("settingsSystemSaved"),
			settingsSystemReset: page("settingsSystemReset"),
		},
	};
	writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
	console.log(`wrote ${out}: ${Object.keys(fixture.sources).length} sources, PHP ${php}`);
};

const check = ([fixturePath, root]) => {
	const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
	const changed = [];
	for (const [file, expected] of Object.entries(fixture.sources)) {
		let actual;
		try {
			actual = sha256(readFileSync(join(root, file)));
		} catch {
			changed.push(`${file}: missing`);
			continue;
		}
		if (actual !== expected) {
			changed.push(`${file}: changed`);
		}
	}
	if (changed.length > 0) {
		console.error("The golden HTML fixture is stale — regenerate it on a box with PHP 8.4:");
		console.error("    v4/scripts/gen-html-fixtures.sh");
		for (const line of changed) {
			console.error(`  ${line}`);
		}
		process.exit(1);
	}
	console.log(`Golden HTML fixture is current: ${Object.keys(fixture.sources).length} sources unchanged`);
};

if (mode === "write") {
	write(args);
} else if (mode === "check") {
	check(args);
} else {
	console.error("usage: fixtures.mjs write <dir> <out> <root> <php> <sources…> | check <fixture> <root>");
	process.exit(2);
}
