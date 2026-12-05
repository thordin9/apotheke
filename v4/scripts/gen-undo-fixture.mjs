#!/usr/bin/env node
// The undo fixture's writer and checker (plan §5 S2.2e-4, D473). `gen-undo-fixture.sh` has already
// booted v3, seeded the catalog and the photos, captured every delete, undo, bar page and refusal
// into `<cap>/<state>.headers` + `.body`, and dumped the rows the sequence left into `final.json`;
// this turns that into `v4/test/fixtures/php-undo.json` with the SHA-256 of every source it was
// derived from.
//
//   node scripts/gen-undo-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-undo-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Three values are normalised out of every body and every header, and only three: a session's CSRF
// token (`<csrf>`, four sessions), the version the footer prints (`<version>`) and the 32 random hex
// of an undo token (`<token>`). The tokens are the ones the capture itself minted (read from its own
// `Location`/JSON answers), never a pattern — the photo names are 32 hex too, and a pattern would
// rewrite them.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Headers that are the client's or the SAPI's, not the app's answer. */
const DROPPED = new Set(["date", "connection", "transfer-encoding", "x-powered-by", "host", "set-cookie", "keep-alive"]);

/**
 * A repeated source entry is a printed count that is not the number of files checked (D467), so the
 * checker refuses one rather than hashing the same file twice.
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
	console.log(`php-undo.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-undo-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-undo-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
refuseDuplicates(sources);

const csrfs = ["admin", "viewer", "maker", "undoer"]
	.map((who) => join(cap, `csrf-${who}.txt`))
	.filter((path) => existsSync(path))
	.map((path) => readFileSync(path, "utf8"))
	.filter((token) => token !== "");

// The tokens the capture minted, in the order it minted them; a repeat is the same token again.
const undo = [...new Set(
	readFileSync(join(cap, "tokens.txt"), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /^[a-f0-9]{32}$/.test(line)),
)];

const normalise = (text) => {
	let body = text;
	for (const token of csrfs) {
		body = body.split(token).join("<csrf>");
	}
	for (const token of undo) {
		body = body.split(token).join("<token>");
	}
	return body.split(`>v${version}<`).join(">v<version><");
};

// `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf\ttokenFrom`.
const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, setup, who, csrf, tokenFrom] = line.split("\t");
		return {
			state,
			method,
			path,
			form: form === "-" ? null : form,
			json: json === "1",
			setup: setup === "-" ? null : setup,
			who,
			csrf: csrf !== "0",
			tokenFrom: tokenFrom === undefined || tokenFrom === "-" ? null : tokenFrom,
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
	for (const name of Object.keys(headers)) {
		headers[name] = normalise(headers[name]);
	}
	const bodyPath = join(cap, `${step.state}.body`);
	const raw = existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : "";
	const body = normalise(raw);
	answers[step.state] = {
		path: normalise(step.path),
		method: step.method,
		status,
		headers,
		contentType: headers["content-type"] ?? "",
		cacheControl: headers["cache-control"] ?? "",
		...(headers.pragma === undefined ? {} : { pragma: headers.pragma }),
		...(headers.expires === undefined ? {} : { expires: headers.expires }),
		...(headers.location === undefined ? {} : { location: headers.location }),
		...(headers.etag === undefined ? {} : { etag: headers.etag }),
		body,
		bodySha256: sha256(body),
		bodyLength: Buffer.byteLength(body),
		request: {
			method: step.method,
			path: normalise(step.path),
			form: step.form === null ? null : [...new URLSearchParams(normalise(step.form))],
			json: step.json,
			setup: step.setup,
			who: step.who,
			csrf: step.csrf,
			tokenFrom: step.tokenFrom,
		},
	};
}

/** The photo files the state script seeded; anything else would be one `ImageStore::store()` named. */
const SEEDED = new Set([
	"a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg",
	"b2c3d4e5f60718293a4b5c6d7e8f9012.jpg",
	"c3d4e5f60718293a4b5c6d7e8f901230.jpg",
	"d4e5f60718293a4b5c6d7e8f90123456.jpg",
	"e5f60718293a4b5c6d7e8f9012345678.jpg",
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
	generatedBy: process.env.FIXTURE_GENERATOR ?? "v4/scripts/gen-undo-fixture.sh",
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

writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`php-undo.json: ${Object.keys(answers).length} answers over ${sources.length} sources`);
