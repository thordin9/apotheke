#!/usr/bin/env node
// The security-writes fixture's writer and checker (plan §5 S1.8, D474–D476).
// `gen-security-writes-fixture.sh` has already booted v3, seeded it, captured every answer into
// `<cap>/<state>.headers` + `.body`, and dumped the rows the sequence left into `final.json`; this
// turns that into `v4/test/fixtures/php-security-writes.json` with the SHA-256 of every source it was
// derived from.
//
//   node scripts/gen-security-writes-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-security-writes-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every body and every header, and only two: a session's CSRF token
// (`<csrf>`, one per session the capture signed in) and the version the footer prints (`<version>`).
// There is no third: this slice mints no token of its own, which is why nothing here is matched by a
// pattern.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
	console.log(`php-security-writes.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-security-writes-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-security-writes-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
refuseDuplicates(sources);

// Every session token the capture minted: two sessions, and the admin's second one after the
// password change rotated it (`csrf-admin2.txt`). Found rather than listed, so a third session is
// normalised without editing this file.
const csrfs = readdirSync(cap)
	.filter((name) => /^csrf-.*\.txt$/.test(name))
	.map((name) => readFileSync(join(cap, name), "utf8"))
	.filter((token) => token !== "");

const normalise = (text) => {
	let body = text;
	for (const token of csrfs) {
		body = body.split(token).join("<csrf>");
	}
	return body.split(`>v${version}<`).join(">v<version><");
};

// `state\tmethod\tpath\tform\tjson\tsetup\twho\tcsrf`.
const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, setup, who, csrf] = line.split("\t");
		return {
			state,
			method,
			path,
			form: form === "-" ? null : form,
			json: json === "1",
			setup: setup === "-" ? null : setup,
			who,
			csrf: csrf !== "0",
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
		},
	};
}

const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));

const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
/** The settings these answers are a function of; every other key is some other page's. */
const WANTED = process.env.FIXTURE_SETTINGS
	? process.env.FIXTURE_SETTINGS.split(",")
	: ["app_name", "auth_enabled", "session_days", "time_format", "timezone"];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const state = existsSync(join(cap, "start.json"))
	? JSON.parse(readFileSync(join(cap, "start.json"), "utf8"))
	: null;

const fixture = {
	generatedBy: process.env.FIXTURE_GENERATOR ?? "v4/scripts/gen-security-writes-fixture.sh",
	php,
	note: process.env.FIXTURE_NOTE ?? "",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		// The app's `timezone` setting, read from the export — never assumed (D451).
		timezone: String(exported.timezone ?? ""),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	state,
	settings,
	answers,
	final,
};

writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`php-security-writes.json: ${Object.keys(answers).length} answers over ${sources.length} sources`);
