#!/usr/bin/env node
// The favourites fixture's writer and checker (plan §5 S2.2f). `gen-favourites-fixture.sh` has already
// booted v3, seeded the catalog, the viewer and the `nobody` account, opened three item pages (so the
// device cookie and the `recent_views` rows exist) and captured every answer into
// `<cap>/<state>.headers` + `.body`; this turns that into `v4/test/fixtures/php-favourites.json` with
// the SHA-256 of every source it was derived from.
//
//   node scripts/gen-favourites-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-favourites-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every body, and only two: a session's CSRF token (`<csrf>`, one
// placeholder for three sessions) and the version the footer prints (`<version>`).
//
// Every step records the request that produced it — method, path, posted fields, whether it asked for
// JSON, any setting stored first, which session sent it, whether it carried the token, and whether it
// carried the device cookie — because the POSTs change the database and the strip depends on both the
// session and `apo_dev`.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Headers that are the client's or the SAPI's, not the app's answer. */
const DROPPED = new Set(["date", "connection", "transfer-encoding", "x-powered-by", "host", "set-cookie", "keep-alive"]);

const readHeaders = (text) => {
	const wanted = {};
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) {
			continue;
		}
		const name = line.slice(0, at).trim().toLowerCase();
		if (DROPPED.has(name)) {
			continue;
		}
		wanted[name] = line.slice(at + 1).trim();
	}
	return Object.fromEntries(Object.keys(wanted).sort().map((name) => [name, wanted[name]]));
};

const mode = process.argv[2];

if (mode === "check") {
	const [, , , out, root, ...sources] = process.argv;
	const fixture = JSON.parse(readFileSync(out, "utf8"));
	let bad = 0;
	for (const file of sources) {
		const want = fixture.sources[file];
		const have = sha256(readFileSync(join(root, file)));
		if (want === undefined) {
			console.error(`${file}: not recorded in ${out} — regenerate it`);
			bad += 1;
		} else if (want !== have) {
			console.error(`${file}: changed since ${out} was generated — regenerate it`);
			bad += 1;
		}
	}
	const extra = Object.keys(fixture.sources).filter((file) => !sources.includes(file));
	for (const file of extra) {
		console.error(`${file}: in the fixture but no longer listed as a source — regenerate it`);
		bad += 1;
	}
	if (bad > 0) {
		process.exit(1);
	}
	console.log(`php-favourites.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-favourites-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-favourites-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}

const token = readFileSync(join(cap, "csrf.txt"), "utf8");
const viewerToken = readFileSync(join(cap, "viewer-csrf.txt"), "utf8");
const nobodyToken = readFileSync(join(cap, "nobody-csrf.txt"), "utf8");
const normalise = (text) =>
	text
		.split(token)
		.join("<csrf>")
		.split(viewerToken)
		.join("<csrf>")
		.split(nobodyToken)
		.join("<csrf>")
		.split(`>v${version}<`)
		.join(">v<version><");

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, setup, who, csrf, device] = line.split("\t");
		return { state, method, path, form, json: json === "1", setup, who, csrf: csrf === "1", device: device === "1" };
	});

const answers = {};
for (const step of steps) {
	const headersText = readFileSync(join(cap, `${step.state}.headers`), "utf8");
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(headersText.split(/\r?\n/, 1)[0])?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.state}: no status line`);
	}
	const headers = readHeaders(headersText);
	// A `Set-Cookie` carrying `apo_dev` is a view being recorded. Only `record()` writes one, so a page
	// that merely READS the list must carry none — captured per answer, because reading never sets it.
	const setCookieHasDevice = /apo_dev=/.test(headersText.split(/\r?\n/).filter((line) => /^set-cookie:/i.test(line)).join("\n"));
	const bodyPath = join(cap, `${step.state}.body`);
	const raw = existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : "";
	const body = normalise(raw);
	answers[step.state] = {
		path: step.path,
		method: step.method,
		status,
		headers,
		contentType: headers["content-type"] ?? "",
		cacheControl: headers["cache-control"] ?? "",
		...(headers.pragma === undefined ? {} : { pragma: headers.pragma }),
		...(headers.expires === undefined ? {} : { expires: headers.expires }),
		body,
		bodySha256: sha256(body),
		bodyLength: Buffer.byteLength(body),
		request: {
			method: step.method,
			path: step.path,
			form: step.form === "-" ? null : [...new URLSearchParams(step.form)],
			json: step.json,
			setup: step.setup === "-" ? null : step.setup,
			who: step.who,
			csrf: step.csrf,
			device: step.device,
		},
	};
}

const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
/** The settings this page's bytes are a function of; every other key is some other page's. */
const WANTED = [
	"app_name",
	"app_tagline",
	"theme_default",
	"accent",
	"default_sort",
	"list_view",
	"page_size",
	"search_typos",
	"overview_open",
	"expiry_soon_days",
	"currency",
	"currency_position",
	"money_format",
	"timezone",
	"recent_limit",
	"recent_scope",
];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const dataset = JSON.parse(readFileSync(join(cap, "dataset.json"), "utf8"));
const state = JSON.parse(readFileSync(join(cap, "state.json"), "utf8"));

const fixture = {
	generatedBy: "v4/scripts/gen-favourites-fixture.sh",
	php,
	note:
		"Raw answers of v3's star and recently-viewed — `POST /item/{id}/fav`, `POST /recent/clear` and " +
		"the list page's strip — captured over HTTP from a migrated, seeded and signed-in SQLite install " +
		"with `APOTHEKE_CLOCK=2026-06-15 09:00:00` and assets' mtimes pinned to 0. The catalog is " +
		"`CatalogTest::seed()`'s six items. The `recent_views` rows and the `apo_dev` id are the ones " +
		"v3's own `/item/{id}` recorded; `favourites-fixture-state.php` dumps them because v4 has no item " +
		"page yet. Normalised out of every body: a CSRF token (`<csrf>`) and the version the footer prints " +
		"(`<version>`).",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		timezone: "UTC",
		device: readFileSync(join(cap, "device.txt"), "utf8"),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	dataset,
	state,
	settings,
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${Object.keys(answers).length} answers, ${sources.length} sources, PHP ${php}, ` +
		`${dataset.items.length} items, ${state.users.length} users, ${state.recent_views.length} views`,
);
