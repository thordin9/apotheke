#!/usr/bin/env node
// The item fixture's writer and checker (plan §5 S2.2e-1). `gen-item-fixture.sh` has already booted v3,
// seeded the catalog, the photos, the attachments and the history, and captured every answer into
// `<cap>/<state>.headers` + `.body`; this turns that into `v4/test/fixtures/php-item.json` with the
// SHA-256 of every source it was derived from.
//
//   node scripts/gen-item-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-item-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every body, and only two: a session's CSRF token (`<csrf>`, one
// placeholder for four sessions) and the version the footer prints (`<version>`).
//
// `Set-Cookie` is captured but not digested: the device id is random and its `Expires` is wall-clock,
// so each line is recorded as a name, a normalised value and its attributes, and the spec compares the
// attributes (D442). A session cookie's value is `<session>`; a 32-hex `apo_dev` value is `<device>`.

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

/** Every `Set-Cookie` line, parsed into what can be compared: name, value shape and attributes. */
const readSetCookie = (text) => {
	const lines = text.split(/\r?\n/).filter((line) => /^set-cookie:/i.test(line));
	return lines.map((line) => {
		const parts = line.slice(line.indexOf(":") + 1).split(";");
		const pair = (parts[0] ?? "").trim();
		const at = pair.indexOf("=");
		const name = at === -1 ? pair : pair.slice(0, at);
		const value = at === -1 ? "" : pair.slice(at + 1);
		const attributes = parts.slice(1).map((part) => {
			const raw = part.trim();
			const eq = raw.indexOf("=");
			if (eq === -1) {
				return raw.toLowerCase();
			}
			const key = raw.slice(0, eq).trim().toLowerCase();
			const val = raw.slice(eq + 1).trim();
			if (key === "expires" || key === "last-modified") {
				return `${key}=<date>`;
			}
			return `${key}=${val}`;
		});
		return {
			name,
			value: name === "apo_dev" && /^[0-9a-f]{32}$/.test(value) ? "<device>" : name === "apothekesid" ? "<session>" : value,
			attributes,
		};
	});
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
	console.log(`${out.split("/").pop()}: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-item-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-item-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}

// The sessions whose CSRF token is normalised to `<csrf>`. The item page's generator writes four
// (D442's report says which); a slice with a different set of sessions names its own through
// `FIXTURE_SESSIONS`, and a token file that is not there is skipped rather than fatal.
const tokens = (process.env.FIXTURE_SESSIONS ?? "admin,admin2,viewer,nobody").split(",")
	.map((who) => join(cap, `csrf-${who}.txt`))
	.filter((path) => existsSync(path))
	.map((path) => readFileSync(path, "utf8"))
	.filter((token) => token !== "");
const normalise = (text) => {
	let out = text;
	for (const token of tokens) {
		out = out.split(token).join("<csrf>");
	}
	return out.split(`>v${version}<`).join(">v<version><");
};

// `state\tmethod\tpath\tjson\tsetup\tjar\twho\tcookie` — eight fields since S2.2e-2, whose forms
// need a setting stored first. The item page's generator still writes seven (no `setup`), and this
// reads both so neither script has to be rerun for the other: a seven-field line has no setup.
const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const fields = line.split("\t");
		const [state, method, path, json] =
			fields.length >= 8
				? [fields[0], fields[1], fields[2], fields[3]]
				: [fields[0], fields[1], fields[2], fields[3]];
		const setup = fields.length >= 8 ? fields[4] : "-";
		const [, , , , , jar, who, cookie] =
			fields.length >= 8
				? fields
				: [fields[0], fields[1], fields[2], fields[3], "-", fields[4], fields[5], fields[6]];
		return { state, method, path, json: json === "1", setup, jar, who, cookie };
	});

const answers = {};
for (const step of steps) {
	const headersText = readFileSync(join(cap, `${step.state}.headers`), "utf8");
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(headersText.split(/\r?\n/, 1)[0])?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.state}: no status line`);
	}
	const headers = readHeaders(headersText);
	const setCookie = readSetCookie(headersText);
	const bodyPath = join(cap, `${step.state}.body`);
	// `curl -I` writes the header BLOCK to its output file, not a body: a HEAD answer has none, so the
	// capture records zero bytes whatever the tool left on disk (D407's rule, applied to HEAD).
	const raw = step.method === "HEAD" || !existsSync(bodyPath) ? "" : readFileSync(bodyPath, "utf8");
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
		setCookie,
		request: {
			method: step.method,
			path: step.path,
			json: step.json,
			// A step that stored a setting (or several, `;`-separated) before it was sent: the replay
			// applies them in this order, exactly as the capture did.
			...(step.setup === "-" ? {} : { setup: step.setup }),
			who: step.who,
			cookie: step.cookie,
		},
	};
}

const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
/** The settings this page's bytes are a function of; every other key is some other page's. */
const WANTED = process.env.FIXTURE_SETTINGS
	? process.env.FIXTURE_SETTINGS.split(",")
	: [
	"app_name",
	"app_tagline",
	"theme_default",
	"accent",
	"currency",
	"currency_position",
	"money_format",
	"date_format",
	"time_format",
	"timezone",
	"expiry_soon_days",
	"max_photos",
	"max_upload_mb",
	"undo_seconds",
	"attach_types",
	"attach_max_mb",
	"attach_max_per_item",
	"lend_due_days",
	"recent_scope",
	"recent_limit",
	"page_size",
];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const state = JSON.parse(readFileSync(join(cap, "state.json"), "utf8"));

const fixture = {
	generatedBy: process.env.FIXTURE_GENERATOR ?? "v4/scripts/gen-item-fixture.sh",
	php,
	note:
		process.env.FIXTURE_NOTE ??
		"Raw answers of v3's item page — `GET|HEAD /item/{id}` — captured over HTTP from a migrated, " +
		"seeded and signed-in SQLite install with `APOTHEKE_CLOCK=2026-06-15 09:00:00` and assets' " +
		"mtimes pinned to 0. The catalog is `CatalogTest::seed()`'s six items plus one whose notes use " +
		"every Markdown construct, three photos on item 1, one on item 4, two attachments and a " +
		"twelve-row history that uses every action `ActivityView` prints. Normalised out of every " +
		"body: a CSRF token (`<csrf>`, four sessions) and the version the footer prints (`<version>`). " +
		"`Set-Cookie` is recorded by name, value shape and attributes, never by digest: the device id " +
		"is random and its `Expires` is wall-clock.",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		// The app's `timezone` setting, read from the export above — not assumed: v3's default is
		// Europe/Athens, and the history times it prints are that zone's, not UTC's.
		timezone: String(exported.timezone ?? ""),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	state,
	settings,
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${Object.keys(answers).length} answers, ${sources.length} sources, PHP ${php}, ` +
		`${state.items.length} items` +
		(state.item_photos === undefined ? "" : `, ${state.item_photos.length} photos`) +
		(state.activity === undefined ? "" : `, ${state.activity.length} activity rows`),
);
