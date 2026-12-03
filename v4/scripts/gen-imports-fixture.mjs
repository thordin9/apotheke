#!/usr/bin/env node
// The CSV-import fixture's writer (plan §5 Phase 5 S5b, D255). `gen-imports-fixture.sh` has already
// booted v3, written the catalogue and the three extra `imports` rows, and captured each request into
// `<cap>/<name>.headers` + `.body` with its method and path in `<cap>/requests.tsv`; this turns that
// into `v4/test/fixtures/php-imports.json`.
//
//   node scripts/gen-imports-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// **One thing is normalised, and only one: the clock.** `Imports::upload()` stores
// `Clock::now()` in `created_at`, and v3's `Clock::now()` with `APOTHEKE_CLOCK` unset is
// `gmdate('Y-m-d H:i:s')` — the wall clock. So every `Y-m-d H:i:s` in a body becomes `<stamp>` on both
// sides. (Pinning `APOTHEKE_CLOCK` would *not* help: v3's `Clock::now()` returns the environment string
// verbatim, so a pinned capture would store `2026-01-02T10:00:00Z` in a datetime column — a v3 quirk
// that v4 must not reproduce, and the reason the export fixture can pin a clock and this one cannot.)
//
// Everything else is v3's bytes: `id`, `file_name`, `total_rows`, the mapping, the sample rows, the
// formula indexes, the `Link` header and both of its directions.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-imports-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer; Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"location",
	"link",
	"content-security-policy",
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
	return Object.fromEntries(Object.keys(wanted).sort().map((name) => [name, wanted[name]]));
};

const statusOf = (path) => {
	const line = readFileSync(path, "utf8").split(/\r?\n/, 1)[0] ?? "";
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(line)?.[1] ?? 0);
	if (status === 0) throw new Error(`${path}: no status line`);
	return status;
};

/** Every `Y-m-d H:i:s` is the wall clock's, on both sides: see the header. */
const STAMP = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g;
const normalise = (text) => text.replace(STAMP, "<stamp>");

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
	generatedBy: "v4/scripts/gen-imports-fixture.sh",
	php,
	note:
		"v3's answers for the three CSV API routes (`modules/ImportExport/Controllers/Api/ImportsController.php` `create|show|preview`, S5b): `POST /api/v1/imports` (multipart `file`), `GET /api/v1/imports/{id}` and `GET /api/v1/imports/{id}/preview`, captured over HTTP from a migrated and seeded SQLite install whose catalogue and three further `imports` rows `v4/scripts/imports-fixture-state.php` wrote. `csv` is the upload's bytes, exactly as sent and stored; import 1 is the row that upload created. The states cover a 201 with `Location`, a 200 with columns and a sample, a done import (no columns), a missing id and a stranger's (the same 404), a viewer's 403 and a signed-out 401, a swept file's 410, the dry run with and without a `map=` query (both `Link` directions), the two mapping refusals, and the three upload refusals. Only the clock is normalised (`<stamp>`): `Imports::upload()` stores `Clock::now()`, and v3's is the wall clock when `APOTHEKE_CLOCK` is unset. `id` is not normalised — the rows are inserted in a fixed order on a fresh database.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	csv: readFileSync(join(cap, "upload.csv"), "utf8"),
	states,
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${requests.length} answers, ${sources.length} sources`);
