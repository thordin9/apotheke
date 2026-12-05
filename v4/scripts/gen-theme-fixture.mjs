#!/usr/bin/env node
// The theme fixture's writer and checker (plan §5 S1.9, D489).
// `gen-theme-fixture.sh` has already booted v3, seeded it, captured every answer into
// `<cap>/<state>.headers` + `.body`, and dumped the settings the sequence leaves into `final.json`;
// this turns that into `v4/test/fixtures/php-theme.json` with the SHA-256 of every source.
//
//   node scripts/gen-theme-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-theme-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Three normalisations, each declared:
//   * a session's CSRF token (`<csrf>`) and the version the footer prints (`<version>`), as every
//     fixture in this repo does;
//   * `expires=<expires>` inside the THEME cookie only — `ThemeController::save()` `:23` passes
//     `time()`, PHP's wall clock, which `APOTHEKE_CLOCK` does not pin, so a fixture cannot store the
//     date and a test cannot compare it byte for byte. The spec asserts the date's format and its
//     distance from the request's own clock instead.
//
// `Set-Cookie` is KEPT here, and as a list: this slice's product IS the header, so the shared
// `DROPPED` set (`date`, `connection`, … ) applies to everything else.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Headers that are the client's or the SAPI's, not the app's answer. `set-cookie` is NOT here. */
const DROPPED = new Set(["date", "connection", "transfer-encoding", "x-powered-by", "host", "keep-alive"]);

/** A repeated source entry is a printed count that is not the number of files checked (D467). */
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

/** The `expires=` date inside a `theme=` cookie, and nowhere else. */
const normaliseCookie = (line) =>
	line.startsWith("theme=") ? line.replace(/expires=[^;]+/, "expires=<expires>") : line;

const readHeaders = (text, normalise) => {
	const wanted = {};
	const cookies = [];
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) {
			continue;
		}
		const name = line.slice(0, at).trim().toLowerCase();
		const value = line.slice(at + 1).trim();
		if (name === "set-cookie") {
			cookies.push(normaliseCookie(normalise(value)));
			continue;
		}
		if (DROPPED.has(name)) {
			continue;
		}
		wanted[name] = normalise(value);
	}
	const sorted = Object.fromEntries(Object.keys(wanted).sort().map((name) => [name, wanted[name]]));
	return { headers: sorted, cookies };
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
	console.log(`php-theme.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-theme-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-theme-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
refuseDuplicates(sources);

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

// `state\tmethod\tpath\tform\tjson\twho\tcsrf`.
const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => {
		const [state, method, path, form, json, who, csrf] = line.split("\t");
		return {
			state,
			method,
			path,
			form: form === "-" ? null : form,
			json: json === "1",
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
	const { headers, cookies } = readHeaders(headersText, normalise);
	const bodyPath = join(cap, `${step.state}.body`);
	const raw = existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : "";
	const body = normalise(raw);
	answers[step.state] = {
		path: normalise(step.path),
		method: step.method,
		status,
		headers,
		setCookie: cookies,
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
			who: step.who,
			csrf: step.csrf,
		},
	};
}

const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));
const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
const WANTED = process.env.FIXTURE_SETTINGS
	? process.env.FIXTURE_SETTINGS.split(",")
	: ["app_name", "theme_default", "time_format", "timezone"];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const state = existsSync(join(cap, "start.json"))
	? JSON.parse(readFileSync(join(cap, "start.json"), "utf8"))
	: null;

const fixture = {
	generatedBy: process.env.FIXTURE_GENERATOR ?? "v4/scripts/gen-theme-fixture.sh",
	php,
	note: process.env.FIXTURE_NOTE ?? "",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		clock: "2026-06-15T09:00:00Z",
		timezone: String(exported.timezone ?? ""),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	state,
	settings,
	answers,
	final,
};

writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`php-theme.json: ${Object.keys(answers).length} answers over ${sources.length} sources`);
