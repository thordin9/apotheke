#!/usr/bin/env node
// The import-job fixture's writer (plan §5 Phase 5 S5c-2, D508). `gen-import-job-fixture.sh` has
// already booted v3, uploaded the CSV, posted every commit and read the job before and after v3's own
// worker ran it; each answer is in `<cap>/<name>.headers` + `.body`, with its method and path in
// `<cap>/requests.tsv`. This turns that into `v4/test/fixtures/php-import-job.json`.
//
//   node scripts/gen-import-job-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// **Nothing is normalised.** The clock is pinned (`APOTHEKE_CLOCK=2026-06-15 09:00:00`) and v3's
// `Clock::now()` returns that string verbatim, so `finished_at` and `created_at` are fixed; the job's
// six fields carry no time at all. The CSRF token never reaches a body here — the API answers are JSON
// — and the one HTML page (`home`, after the import) is captured for the count the dashboard shows.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , mode, cap, outJson, root, php, version, ...sources] = process.argv;
if (mode !== "write" || version === undefined) {
	console.error("usage: gen-import-job-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}
if (outJson === undefined) {
	console.error("usage: gen-import-job-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer; Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"location",
	"expires",
	"pragma",
	"content-security-policy",
	"cross-origin-opener-policy",
	"cross-origin-resource-policy",
	"x-content-type-options",
	"x-frame-options",
	"referrer-policy",
];

const readHeaders = (path) => {
	const wanted = {};
	for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) continue;
		const name = line.slice(0, at).trim().toLowerCase();
		if (PINNED.includes(name) && wanted[name] === undefined) wanted[name] = line.slice(at + 1).trim();
	}
	return Object.fromEntries(
		Object.keys(wanted)
			.sort()
			.map((name) => [name, wanted[name]]),
	);
};

const statusOf = (path) => {
	const line = readFileSync(path, "utf8").split(/\r?\n/, 1)[0] ?? "";
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(line)?.[1] ?? 0);
	if (status === 0) throw new Error(`${path}: no status line`);
	return status;
};

/**
 * Two values an HTML page prints that are not the app's answer: the session's CSRF token, and the
 * version the footer prints (v4's own). The API answers carry neither.
 */
const CSRF = /(<meta name="csrf" content=")[^"]*(")|(name="csrf" value=")[^"]*(")/g;
const normalise = (text) =>
	text
		.replace(CSRF, (_all, meta) => (meta !== undefined ? `${meta}<csrf>"` : 'name="csrf" value="<csrf>"'))
		.split(`>v${version}<`)
		.join("><version><")

const requests = readFileSync(join(cap, "requests.tsv"), "utf8")
	.split(/\r?\n/)
	.filter((line) => line !== "")
	.map((line) => {
		const [name, method, path] = line.split("\t");
		return { name, method, path };
	});

const states = {};
for (const { name, method, path } of requests) {
	const headers = readHeaders(join(cap, `${name}.headers`));
	// `php-api.json`'s own note: PHP's session_start() cache limiter (`Pragma`, the 1981 `Expires`)
	// rides on /api/ answers because a session starts on the request, and is not part of the API
	// contract. The page answers DO pin it (the page's session rule), so only the API's are dropped.
	if (path.startsWith("/api/")) {
		delete headers.pragma;
		delete headers.expires;
	}
	const state = { method, path, status: statusOf(join(cap, `${name}.headers`)), headers };
	let body = "";
	try {
		body = readFileSync(join(cap, `${name}.body`), "utf8");
	} catch {
		body = "";
	}
	if (body !== "") state.body = normalise(body);
	states[name] = state;
}

const fixture = {
	generatedBy: "v4/scripts/gen-import-job-fixture.sh",
	php,
	note:
		"v3's answers for `POST /api/v1/imports/{id}/commit` (`modules/ImportExport/Controllers/Api/ImportsController.php` `:149-196` and `::accepted()` `:199-202`, S5c-2) and for the job it queues, captured over HTTP from a migrated and seeded SQLite install at APOTHEKE_CLOCK=2026-06-15 09:00:00. `csv` is the upload's bytes; import 1 is the row that upload created, and `imports-fixture-state.php` wrote 2 (done), 3 (its file swept) and 4 (another account's). The refusals are captured against import 1 before any job exists — a non-JSON body (400), a mapping naming `name` twice (422 on `map`), a file with an error row and no `skip_errors` (422 on `rows`, the API's own sentence), no CSRF token (419), a viewer's role (403), signed out (401), a stranger's import and a missing id (the same 404), a done import (409) and a swept file (410). Then the commit: 202, the job's six fields and `Location: /api/v1/jobs/1`; a second submit while it is queued answers that same job byte for byte (the pair). The queued job is read through `GET /api/v1/jobs/1`, then v3's own worker (`spark jobs:work --once`) runs it, and the job is read again — done, its `result` the commit's summary, its `progress` done/total — with the import row and the dashboard after it. Nothing is normalised: the clock is pinned and the API's answers carry no token; final.json is the database after the last answer, the `jobs` row included.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	csv: readFileSync(join(cap, "upload.csv"), "utf8"),
	states,
};

const final = JSON.parse(readFileSync(join(cap, "final.json"), "utf8"));
fixture.final = final;

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${requests.length} answers, ${sources.length} sources`);
