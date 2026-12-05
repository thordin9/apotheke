#!/usr/bin/env node
// The save fixture's writer and checker (plan §5 S2.2e-3, D460). `gen-save-fixture.sh` has already
// booted v3, seeded the catalog and item 1, captured every `POST /save` answer into
// `<cap>/<state>.headers` + `.body`, and dumped the rows the sequence left into `final.json`; this
// turns that into `v4/test/fixtures/php-save.json` with the SHA-256 of every source it was derived
// from.
//
//   node scripts/gen-save-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-save-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every body, and only two: a session's CSRF token (`<csrf>`, three
// sessions) and the version the footer prints (`<version>`).
//
// The end state is normalised twice more, and both are the same kind of fact — a value the app never
// chooses: an undo token is 32 random hex (`<token>`), and a stored photo's file name is 32 random hex
// (`<stored>`) because `ImageStore::store()` names what it decodes. Everything else in `final` is
// v3's own row, byte for byte.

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

/**
 * A repeated source entry is a printed count that is not the number of files checked (D467), so the
 * checker refuses one: 37 entries over 36 distinct files was this script's own answer until then.
 */
const refuseDuplicates = (sources) => {
	const seen = new Set();
	for (const file of sources) {
		if (seen.has(file)) {
			console.error(`${file}: listed twice in SOURCES — a count must be the count checked (D467)`);
			process.exit(1);
		}
		seen.add(file);
	}
};

const mode = process.argv[2];

if (mode === "check") {
	const [, , , out, root, ...sources] = process.argv;
	refuseDuplicates(sources);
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
	console.log(`php-save.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-save-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-save-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
refuseDuplicates(sources);

const tokens = ["csrf-admin.txt", "csrf-viewer.txt", "csrf-maker.txt", "csrf-steward.txt"]
	.map((name) => join(cap, name))
	.filter((path) => existsSync(path))
	.map((path) => readFileSync(path, "utf8"))
	.filter((token) => token !== "");
// The shells print the token, but this fixture reads it from a page it does not keep: the capture
// writes each session's token beside the steps (`gen-save-fixture.sh`'s `page_token`), so the
// normaliser takes the three files when they exist and falls back to the meta of the kept pages.
const printed = ["admin", "viewer", "maker", "steward"]
	.map((who) => join(cap, `${who}-page.html`))
	.filter((path) => existsSync(path))
	.map((path) => /<meta name="csrf" content="([^"]*)"/.exec(readFileSync(path, "utf8"))?.[1] ?? "")
	.filter((token) => token !== "");
const csrfs = [...new Set([...tokens, ...printed])];

const normalise = (text) => {
	let body = text;
	for (const token of csrfs) {
		body = body.split(token).join("<csrf>");
	}
	return body.split(`>v${version}<`).join(">v<version><");
};

// `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf\tphoto`.
const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, setup, who, csrf, photo] = line.split("\t");
		return {
			state,
			method,
			path,
			form: form === "-" ? null : form,
			json: json === "1",
			setup: setup === "-" ? null : setup,
			who,
			csrf: csrf !== "0",
			photo: photo === "1",
		};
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
		...(headers.location === undefined ? {} : { location: headers.location }),
		body,
		bodySha256: sha256(body),
		bodyLength: Buffer.byteLength(body),
		request: {
			method: step.method,
			path: step.path,
			form: step.form === null ? null : [...new URLSearchParams(step.form)],
			json: step.json,
			setup: step.setup,
			who: step.who,
			csrf: step.csrf,
			photo: step.photo,
		},
	};
}

/** The three photo files the state script seeded; anything else is one `ImageStore::store()` named. */
const SEEDED = new Set([
	"a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg",
	"b2c3d4e5f60718293a4b5c6d7e8f9012.jpg",
	"c3d4e5f60718293a4b5c6d7e8f90123.jpg",
]);
const stored = (file) => (file === null || file === undefined || SEEDED.has(String(file)) ? file : "<stored>");

const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));
for (const photo of final.item_photos) {
	photo.file = stored(photo.file);
}
for (const item of final.items) {
	item.image = stored(item.image);
}
for (const token of final.undo_tokens) {
	token.token = "<token>";
}

const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
/** The settings these answers are a function of; every other key is some other page's. */
const WANTED = process.env.FIXTURE_SETTINGS
	? process.env.FIXTURE_SETTINGS.split(",")
	: ["app_name", "timezone", "undo_seconds", "currency", "date_format", "time_format", "page_size"];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const fixture = {
	generatedBy: process.env.FIXTURE_GENERATOR ?? "v4/scripts/gen-save-fixture.sh",
	php,
	note: process.env.FIXTURE_NOTE ?? "",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		// The app's `timezone` setting, read from the export — never assumed (D451).
		timezone: String(exported.timezone ?? ""),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	dataset: JSON.parse(readFileSync(join(cap, "dataset.json"), "utf8")),
	state: JSON.parse(readFileSync(join(cap, "start.json"), "utf8")),
	settings,
	answers,
	final,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${Object.keys(answers).length} answers, ${sources.length} sources, PHP ${php}, ` +
		`${final.items.length} items, ${final.locations.length} locations, ${final.activity.length} activity rows, ` +
		`${final.undo_tokens.length} undo tokens`,
);
