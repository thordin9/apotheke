#!/usr/bin/env node
// The backup-download fixture's writer (plan §5 Phase 5 S6b.1, D262). `gen-backup-download-fixture.sh`
// has already booted v3, written the catalogue, captured `GET|HEAD /backup.zip` and read the two
// archives back with PHP's `ZipArchive`; this turns that into
// `v4/test/fixtures/php-backup-download.json`.
//
//   node scripts/gen-backup-download-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// Two things are deliberately not in the file:
//   * the archives' bytes. A zip carries the temp file's mtime and libzip's DEFLATE, so its bytes are
//     not a contract (`zip.ts`'s header says the same); the entries and `backup.json` are.
//   * a normalised `Content-Length`. v3's number is libzip's size for v3's bytes; the case compares
//     v4's header with v4's own body.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-backup-download-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer; Date, Connection, Host, Expires/Pragma and `X-Powered-By` are the server's. */
const PINNED = ["content-type", "cache-control", "content-disposition", "content-length", "location"];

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

const answer = (name, withBody) => {
	const out = { status: statusOf(join(cap, `${name}.headers`)), headers: readHeaders(join(cap, `${name}.headers`)) };
	if (withBody) {
		const body = readFileSync(join(cap, `${name}.body`));
		out.bytes = body.length;
		out.sha256 = sha256(body);
	}
	return out;
};

const zips = JSON.parse(readFileSync(join(cap, "zip.json"), "utf8"));
const seed = JSON.parse(readFileSync(join(cap, "seed.json"), "utf8"));

const sentences = (path) => {
	const html = readFileSync(join(cap, `${path}.body`), "utf8");
	return [...html.matchAll(/<p>([^<]+)<\/p>/g)].map((match) => match[1]);
};

const fixture = {
	generatedBy: "v4/scripts/gen-backup-download-fixture.sh",
	php,
	note:
		"v3's answers for `GET /backup.zip` and `HEAD /backup.zip` (`modules/Backup/Controllers/BackupController.php:52-73`, " +
		"`StreamedResponse` and `Backups::create()`), captured over HTTP from a migrated and seeded SQLite install whose " +
		"catalogue `v4/scripts/backup-download-state.php` wrote, with `APOTHEKE_CLOCK=\"2026-01-02 10:00:00\"` (the stored form " +
		"v3 answers verbatim) and `TZ=UTC`. `states.zip.archive` and `states.zip.empty` are what PHP's `ZipArchive` reads back " +
		"out of v3's two archives — every entry's name, method, size and crc32, and `backup.json`'s text — because the " +
		"archive's own bytes are not reproducible (a temp file's mtime, and libzip's DEFLATE). `Content-Length` is captured " +
		"as evidence that v3 sends one; the number is libzip's, so the case compares v4's header with v4's own body. " +
		"`states.signed_out` is the 303 to `/login`, `states.denied` the permission filter's 403 page and its sentence. " +
		"Every header value is v3's; `Date`, `Expires`, `Pragma` and `X-Powered-By` are the server's and are not kept.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	clock: "2026-01-02 10:00:00",
	states: {
		archive: answer("archive", true),
		head: answer("head", false),
		empty: answer("empty", true),
		signed_out: answer("signed_out", false),
		denied: { ...answer("denied", false), sentences: sentences("denied") },
		zip: zips,
		// The rows those archives were made of, captured rather than typed: the test inserts these.
		seed,
	},
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${sources.length} sources, ${zips.archive.entries.length} + ${zips.empty.entries.length} entries`);
