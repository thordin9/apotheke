#!/usr/bin/env node
// The parity fixture (plan §5 P7.2, D540): v3's own answers to the differential recorder's step list,
// captured over HTTP from the running PHP app.
//
//     bash v4/scripts/gen-parity-fixture.sh            # boot PHP and rewrite test/fixtures/php-parity.json
//     node v4/scripts/gen-parity-fixture.mjs --check   # hashes only, no PHP (this is what CI runs)
//
// The steps are `tests/parity/recorder.php`'s at `5d65939e^`, unchanged, and the case that replays
// them against v4 is `test/parity/parity-recorder.spec.ts`. What is stored here is what PHP actually
// sent: status, the headers a comparator can keep, and the body bytes — with one normalisation, the
// CSRF token a page prints (which is random per boot), replaced by `CSRF`. Everything else, including
// the header filtering, happens in the case, so v3's answer is stored un-normalised and one
// comparator — `test/parity/recorder.ts` — decides what "the same" means.
//
// The state is a fresh installation at a pinned clock: `apotheke:migrate` then `apotheke:seed`, an
// admin signed in with `APP_PASSWORD`, and `PUBLIC_URL=http://catalog.example/` — v3's own harness
// environment in `parity_legacy_pair()`. The sign-in is not a recorded step (v3's client was already
// signed in when its list began); it is how the session is established on both sides.
//
// `files` and `db` from v3's snapshot are not captured: they walk the PHP data directory, and v4 has
// none (`recorder.ts`'s header says where that state is pinned instead).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const OUT = path.join(ROOT, "v4/test/fixtures/php-parity.json");

/** Every PHP file the recorded answers are derived from. A change to one must regenerate. */
const SOURCES = [
	"app/Config/Routes.php",
	"modules/Core/Controllers/HealthController.php",
	"modules/ControlPanel/Controllers/ControlPanelController.php",
	"modules/Catalog/Controllers/ListController.php",
];

const sha = (file) => createHash("sha256").update(readFileSync(path.join(ROOT, file))).digest("hex");

const sourceHashes = () => Object.fromEntries(SOURCES.map((file) => [file, sha(file)]));

/** The four headers no answer can repeat: v3's `parity_headers()` drops them, and so does this. */
const DROPPED = new Set(["date", "host", "set-cookie", "content-length"]);

const headersOf = (response) => {
	const out = {};
	for (const [name, value] of response.headers) {
		if (!DROPPED.has(name.toLowerCase())) {
			out[name.toLowerCase()] = value;
		}
	}
	return out;
};

const normalize = (html) =>
	html
		.replace(/(name="csrf" content=")[a-f0-9]+(")/g, "$1CSRF$2")
		.replace(/(name="csrf" value=")[a-f0-9]+(")/g, "$1CSRF$2");

const BASE = process.env.BASE ?? "";
let jar = new Map();

const ask = async (method, pathname, form) => {
	const init = { headers: {}, method, redirect: "manual" };
	if (jar.size > 0) {
		init.headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
	}
	if (form !== undefined) {
		const body = new URLSearchParams(form).toString();
		init.body = body;
		init.headers["content-type"] = "application/x-www-form-urlencoded";
		init.headers.origin = BASE;
		init.headers.referer = `${BASE}${pathname}`;
	}
	const response = await fetch(`${BASE}${pathname}`, init);
	for (const cookie of response.headers.getSetCookie?.() ?? []) {
		const [pair] = cookie.split(";");
		const at = pair.indexOf("=");
		jar.set(pair.slice(0, at), pair.slice(at + 1));
	}
	const body = await response.text();

	return { status: response.status, headers: headersOf(response), body };
};

const fail = (message) => {
	console.error(`gen-parity-fixture: ${message}`);
	process.exit(1);
};

if (process.argv.includes("--check")) {
	const fixture = JSON.parse(readFileSync(OUT, "utf8"));
	const have = sourceHashes();
	const stale = SOURCES.filter((file) => fixture.sources?.[file] !== have[file]);
	if (stale.length > 0) {
		fail(`stale: ${stale.join(", ")} — rerun v4/scripts/gen-parity-fixture.sh`);
	}
	console.log(`the parity fixture is current: ${SOURCES.length} sources unchanged.`);
	process.exit(0);
}

if (BASE === "") {
	fail("BASE is not set — run v4/scripts/gen-parity-fixture.sh, which boots the server first");
}

// --- the session the steps run in: cookie consent, then the admin's sign-in -----------------------
await ask("POST", "/consent", { consent: "accept", return: "/" });
const loginPage = await ask("GET", "/login");
const loginToken = /name="csrf" value="([a-f0-9]+)"/.exec(loginPage.body)?.[1] ?? "";
if (loginToken === "") {
	fail("no CSRF token on /login");
}
const signedIn = await ask("POST", "/login", {
	csrf: loginToken,
	username: "admin",
	password: process.env.APP_PASSWORD ?? "fixture-password",
});
if (signedIn.status !== 303 || signedIn.headers.location !== "/") {
	fail(`sign-in answered ${signedIn.status} ${signedIn.headers.location ?? ""}`);
}

// --- `parity_capture()`'s steps, in its order -----------------------------------------------------
const home = await ask("GET", "/");
const healthz = await ask("GET", "/healthz");
const health = await ask("GET", "/health");
const exportBefore = await ask("GET", "/settings/export.json");
if (home.status !== 200) {
	fail(`install status ${home.status}`);
}
if (healthz.status !== 200 || healthz.body !== "ok") {
	fail(`healthz ${healthz.status} ${healthz.body}`);
}
const pageToken = /name="csrf" content="([a-f0-9]+)"/.exec(home.body)?.[1] ?? "";
if (pageToken === "") {
	fail("no CSRF token on the install page");
}
const save = await ask("POST", "/settings/general", {
	csrf: pageToken,
	app_name: "Parity Store",
	app_tagline: "the storehouse for your stuff",
	public_url: "http://catalog.example/",
});
if (save.status !== 303) {
	fail(`settings save status ${save.status} ${save.body.slice(0, 180)}`);
}
const exportAfter = await ask("GET", "/settings/export.json");
if (JSON.parse(exportAfter.body).settings?.app_name !== "Parity Store") {
	fail("settings were not saved");
}
const page = await ask("GET", "/settings/general?done=saved");

// --- `parity_core_capture()`: the bare probes and the three spellings of one original's URL --------
const coreHealthz = await ask("GET", "/healthz");
const coreHealth = await ask("GET", "/health");
const originals = {};
for (const pathname of ["/originals/guess.jpg", "/Originals/guess.jpg", "/ORIGINALS/guess.jpg"]) {
	const answer = await ask("GET", pathname);
	originals[pathname] = { status: answer.status, body: answer.body, type: answer.headers["content-type"] ?? "" };
}

const exportOf = (answer) => ({ status: answer.status, headers: answer.headers, json: JSON.parse(answer.body) });

const fixture = {
	generatedBy: "v4/scripts/gen-parity-fixture.sh",
	php: process.env.PHP_VERSION ?? "",
	note:
		"v3's own answers to tests/parity/recorder.php's step list, captured over HTTP from the PHP app at " +
		"a fresh install, a pinned clock (2026-06-15 09:00:00) and an admin signed in. The only " +
		"normalisation is the CSRF token (CSRF), which is random per boot; the header filtering and the " +
		"comparison are test/parity/recorder.ts's, applied to both sides. files and db are not captured: " +
		"they walk the PHP data directory, and v4 has none.",
	sources: sourceHashes(),
	install: { status: home.status, headers: home.headers, html: normalize(home.body) },
	healthz: {
		status: healthz.status,
		body: healthz.body,
		version: healthz.headers["x-apotheke-version"] ?? "",
		headers: healthz.headers,
		health_status: health.status,
		health_json: JSON.parse(health.body),
		health_headers: health.headers,
	},
	settings: {
		export_before: exportOf(exportBefore),
		save_status: save.status,
		save_location: save.headers.location ?? "",
		export_after: exportOf(exportAfter),
		page_status: page.status,
		page_html: normalize(page.body),
		page_headers: page.headers,
	},
	core: {
		healthz: { status: coreHealthz.status, body: coreHealthz.body, headers: coreHealthz.headers },
		health: { status: coreHealth.status, body: coreHealth.body, headers: coreHealth.headers },
		originals,
	},
};

writeFileSync(OUT, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${OUT} (install ${fixture.install.html.length} B, page ${fixture.settings.page_html.length} B)`);
