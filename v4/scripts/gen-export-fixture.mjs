#!/usr/bin/env node
// The export fixture's writer (plan §5 Phase 5 S5a, D248). `gen-export-fixture.sh` has already booted
// v3, written the catalogue and captured `GET /export.csv` into `<cap>/<name>.headers` + `.body`; this
// turns that into `v4/test/fixtures/php-export.csv` (the bytes, untouched) and `php-export.json` (what
// they are, where they came from, and the two smaller answers beside them).
//
//   node scripts/gen-export-fixture.mjs <cap-dir> <out.csv> <out.json> <repo-root> <php> <sources…>
//
// **Nothing is normalised.** The body is v3's bytes: the BOM is there, the trailing newline is there,
// and `today` in the filename is the pinned clock's date. The CSV is stored as a file rather than as a
// JSON string so a reviewer can read the diff the way a client reads the download.

import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outCsv, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error(
		"usage: gen-export-fixture.mjs <cap-dir> <out.csv> <out.json> <repo-root> <php> <sources…>",
	);
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer; Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-disposition",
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

const answer = (name) => {
	const headers = readHeaders(join(cap, `${name}.headers`));
	const out = { status: statusOf(join(cap, `${name}.headers`)), headers };
	// A HEAD has no body file at all: its answer is its headers, and `answer` says so by leaving the
	// key out rather than storing an empty string.
	if (name !== "head") {
		const body = readFileSync(join(cap, `${name}.body`));
		if (body.length > 0) out.body = body.toString("utf8");
	}
	return out;
};

const exportBody = readFileSync(join(cap, "export.body"));
copyFileSync(join(cap, "export.body"), outCsv);

const fixture = {
	generatedBy: "v4/scripts/gen-export-fixture.sh",
	php,
	note:
		"v3's bytes for `GET /export.csv` (`modules/ImportExport/Controllers/ImportController.php:94-106` with `CsvExport` and `CsvCells`), captured over HTTP from a migrated and seeded SQLite install whose eight items `v4/scripts/export-fixture-state.php` wrote, with `APOTHEKE_CLOCK=2026-01-02T10:00:00Z`, `TZ=Europe/Athens` and `CURRENCY=EUR`. `php-export.csv` is that body verbatim: the UTF-8 BOM, the twenty-column header, then every item by location, category and name, `fputcsv()`-quoted with a backslash escape character, final newline included. `states.export` repeats the bytes as a string so the fixture is one file's worth of evidence on its own; `states.empty` is the same route with every item deleted (BOM and header only); `states.head` is a HEAD, which keeps the headers and sends no body; `states.guest` is the refusal an anonymous client gets, captured before signing in. Nothing is normalised: `today` in the filename is the pinned clock's date in the app's zone.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	bytes: exportBody.length,
	sha256: sha256(exportBody),
	states: {
		export: answer("export"),
		empty: answer("empty"),
		head: answer("head"),
		guest: answer("guest"),
	},
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outCsv} (${exportBody.length} B) and ${outJson}: ${sources.length} sources`);
