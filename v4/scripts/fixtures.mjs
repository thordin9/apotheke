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
	const fixture = {
		generatedBy: "v4/scripts/gen-html-fixtures.sh",
		php,
		// What the fixture is: the PHP app's own answers, captured with an empty data directory, no
		// cookies, and every asset's mtime pinned to 0 (see the script for why that is what makes the
		// `?v=` cache keys reproducible).
		note: "Raw output of the v3 app as the signed-in admin with consent given: GET /login (200), GET /nope (404), POST /settings (405); GET /settings (200, the section list) and GET /settings/data and POST /settings/import (200, accepted; 422, refused); GET /settings/{general,locale,list,limits,labels,uploads} at default; and, for general, the page ?done=saved after a save, ?done=reset after a reset, and the 422 a refused save answers; GET /settings/appearance at default and the page ?done=saved after a save of a non-default accent. The only normalisation is the session's CSRF token, stored as <csrf> (see the script); no timestamp renders on any of these pages. `writes` also carries the two answers the followed POSTs cannot show: the 303 that carries the `Location`, and the 200 JSON a fetch form reads, each with every header but `date`, `set-cookie` and `transfer-encoding`.",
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
			settingsAppearanceSaved: page("settingsAppearanceSaved"),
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
