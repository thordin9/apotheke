#!/usr/bin/env node
// The CSV import's web fixture, writer and checker (plan §5 Phase 5 S5c-1, D496).
// `gen-import-web-fixture.sh` has already booted v3, run the sequence and captured every answer into
// `<cap>/<state>.headers` + `.body`, listed the requests in `<cap>/requests.tsv` and dumped the
// database into `<cap>/final.json`; this turns that into `v4/test/fixtures/php-import-web.json`.
//
//   node scripts/gen-import-web-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>
//   node scripts/gen-import-web-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two normalisations, the repo's usual two: the session's CSRF token (`<csrf>`) and the version the
// footer prints (`<version>`). The clock is NOT normalised: the capture pins `APOTHEKE_CLOCK` with a
// space (`2026-06-15 09:00:00`), which is the stored form `Clock::now()` returns verbatim, so every
// `created_at` and the home page's "15 Jun 2026, 12:00" are v3's bytes.
//
// A request carries the form it posted WITHOUT the token, the account the token belonged to, and the
// uploaded file's name — enough for a replay to post the same thing, and no token a fixture cannot
// know.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const readHeaders = (text) => {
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
			cookies.push(value);
			continue;
		}
		if (DROPPED.has(name)) {
			continue;
		}
		wanted[name] = value;
	}
	const sorted = Object.fromEntries(Object.keys(wanted).sort().map((name) => [name, wanted[name]]));
	return { headers: sorted, cookies };
};

/** The status a curl header dump starts with. */
const statusOf = (text) => {
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(text)?.[1] ?? 0);
	if (status === 0) {
		throw new Error("no status line in a captured answer");
	}
	return status;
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
	console.log(`php-import-web.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-import-web-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-import-web-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
refuseDuplicates(sources);

const tokens = readdirSync(cap)
	.filter((name) => /^csrf-.*\.txt$/.test(name))
	.map((name) => readFileSync(join(cap, name), "utf8"))
	.filter((token) => token !== "");

const normalise = (text) => {
	let body = text.split(`>v${version}<`).join("><version><");
	for (const token of tokens) {
		body = body.split(token).join("<csrf>");
	}
	return body;
};

const FILTER_SETTINGS = (process.env.FIXTURE_SETTINGS ?? "").split(",").filter((name) => name !== "");

const requests = readFileSync(join(cap, "requests.tsv"), "utf8")
	.split(/\r?\n/)
	.filter((line) => line !== "")
	.map((line) => {
		const [name, method, path, form, csrf, jar, file] = line.split("\t");
		const pairs = form === "-" || form === "" ? [] : form.split("&").map((pair) => pair.split("="));
		return {
			name,
			method,
			path,
			form: pairs.map(([k, ...rest]) => [k, rest.join("=")]),
			who: csrf === "-" ? null : csrf,
			jar: jar.replace(/^.*\//, ""),
			file: file === "-" || file === "" ? null : file,
		};
	});

const answers = {};
for (const request of requests) {
	const headerText = readFileSync(join(cap, `${request.name}.headers`), "utf8");
	const { headers, cookies } = readHeaders(headerText);
	let body = "";
	// A HEAD answer has no body. `curl -I` writes the HEADER BLOCK to its output file, so reading it
	// back would put a second copy of the headers in the fixture (D407's trap, one level up).
	if (request.method !== "HEAD") {
		try {
			body = readFileSync(join(cap, `${request.name}.body`), "utf8");
		} catch {
			body = "";
		}
	}
	const normalised = normalise(body);
	answers[request.name] = {
		method: request.method,
		path: request.path,
		status: statusOf(headerText),
		headers,
		setCookie: cookies.map(normalise),
		body: normalised,
		bodySha256: sha256(normalised),
		bodyLength: normalised.length,
		request: {
			form: request.form,
			who: request.who,
			jar: request.jar,
			file: request.file,
		},
	};
}

const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));
const settings = {};
for (const row of final.settings) {
	if (FILTER_SETTINGS.includes(String(row.name)) || row.name === "auth_enabled") {
		settings[String(row.name)] = row.value;
	}
}

const files = {};
for (const name of ["upload.csv", "clean.csv"]) {
	try {
		files[name] = readFileSync(join(cap, name), "utf8");
	} catch {
		// A file the sequence no longer uploads is not carried.
	}
}

const fixture = {
	generatedBy: "v4/scripts/gen-import-web-fixture.sh",
	php,
	note:
		process.env.FIXTURE_NOTE ??
		"v3's answers for the nine CSV-import web routes and the tables the sequence leaves.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	files,
	settings,
	answers,
	final: { tables: final.tables },
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${out}: ${requests.length} answers, ${sources.length} sources`);
