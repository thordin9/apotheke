#!/usr/bin/env node
// The taxonomy fixture's writer and checker (plan §5 S2.2d). `gen-taxonomy-fixture.sh` has already
// booted v3, seeded the catalog and the viewer account, run the request sequence and captured every
// answer into `<cap>/<state>.headers` + `.body`; this turns that into `v4/test/fixtures/php-taxonomy.json`
// with the SHA-256 of every source it was derived from.
//
//   node scripts/gen-taxonomy-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-taxonomy-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every page, and only two: the session's CSRF token (`<csrf>`) and
// the version the footer prints (`<version>`), exactly as the list and filters fixtures do it.
//
// `final` is the rows the capture LEFT behind: locations, categories, the two item columns and every
// `activity` row. The replay compares its own database with it, which is how a moved item, a moved
// sub-location and a history row queued inside the delete's unit are all checked against v3 rather
// than against v4's own expectation.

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
	console.log(`php-taxonomy.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-taxonomy-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-taxonomy-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}

const token = readFileSync(join(cap, "csrf.txt"), "utf8");
const viewerToken = readFileSync(join(cap, "viewer-csrf.txt"), "utf8");
// The viewer's page prints its own session's token, so both are normalised: one `<csrf>` placeholder,
// two sessions.
const normalise = (text) =>
	text
		.split(token)
		.join("<csrf>")
		.split(viewerToken)
		.join("<csrf>")
		.split(`>v${version}<`)
		.join(">v<version><");

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, setup, who, csrf] = line.split("\t");
		return { state, method, path, form, json: json === "1", setup, who, csrf: csrf === "1" };
	});

const answers = {};
for (const step of steps) {
	const headersText = readFileSync(join(cap, `${step.state}.headers`), "utf8");
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(headersText.split(/\r?\n/, 1)[0])?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.state}: no status line`);
	}
	const headers = readHeaders(headersText);
	const bodyPath = join(cap, `${step.state}.body`);
	// A HEAD answer has no body file at all; the digest of nothing is the empty string's, and the
	// length is 0 (`gen-media-fixture.mjs`'s rule, D407).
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
	"expiry_soon_days",
	"currency",
	"currency_position",
	"money_format",
	"timezone",
	"saved_filters_max",
	"overview_open",
	"search_typos",
];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const dataset = JSON.parse(readFileSync(join(cap, "dataset.json"), "utf8"));
const state = JSON.parse(readFileSync(join(cap, "state.json"), "utf8"));
const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));

const fixture = {
	generatedBy: "v4/scripts/gen-taxonomy-fixture.sh",
	php,
	note:
		"Raw answers of v3's Manage pages — `GET /locations`, `GET /categories`, their two POSTs, the " +
		"delete confirmation and the `notFound` rows — captured over HTTP from a migrated, seeded and " +
		"signed-in SQLite install with `APOTHEKE_CLOCK=2026-06-15 09:00:00` and assets' mtimes pinned " +
		"to 0. The catalog is `CatalogTest::seed()`'s six items, inserted by `list-fixture-state.php`; " +
		"the viewer account is `taxonomy-fixture-state.php`'s. The POSTs change the database, so " +
		"`answers` is a SEQUENCE: the replay sends the recorded requests in this order, and `final` is " +
		"the state v3 left behind. Normalised out of every page: the CSRF token (`<csrf>`) and the " +
		"version the footer prints (`<version>`).",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		timezone: "UTC",
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	dataset,
	state,
	settings,
	answers,
	final,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${Object.keys(answers).length} answers, ${sources.length} sources, PHP ${php}, ` +
		`${dataset.items.length} items, ${final.activity.length} activity rows`,
);
