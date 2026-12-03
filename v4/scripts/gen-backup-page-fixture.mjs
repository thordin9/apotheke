#!/usr/bin/env node
// The `/backup` page fixture's writer (plan §5 Phase 5 S6b.3, D275).
// `gen-backup-page-fixture.sh` has already booted v3, captured the three HTTP answers and rendered the
// hosted fragment; this turns that into `v4/test/fixtures/php-backup.json`.
//
//   node scripts/gen-backup-page-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// Two normalisations, both of a value the capture cannot reproduce and v4 cannot guess:
//   * every occurrence of the session's CSRF token becomes `<csrf>`;
//   * the restore upload's token in the preview's hidden field becomes `<id>` (v4 carries the upload's
//     id there instead — D275's protocol, and the only field that differs between the runtimes).
// Nothing else is touched: the captured pages are the oracle byte for byte, including the whitespace
// run and the formatted date.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-backup-page-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (name) => readFileSync(join(cap, `${name}.body`), "utf8");
const PINNED = ["content-type", "cache-control", "location"];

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

const body = {
	default: read("default"),
	preview: read("preview"),
	expired: read("expired"),
};

const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(body.default)?.[1] ?? "";
if (csrf === "") throw new Error("the default page carries no CSRF token");
const upload = /name="token" value="([a-f0-9]{32})"/.exec(body.preview)?.[1] ?? "";
if (upload === "") throw new Error("the preview page carries no upload token");

const normalise = (text) =>
	text.split(csrf).join("<csrf>").split(upload).join("<id>").split("TOKEN").join("<csrf>");

const page = (name) => ({
	status: statusOf(join(cap, `${name}.headers`)),
	headers: readHeaders(join(cap, `${name}.headers`)),
	body: normalise(body[name]),
});

const hosted = normalise(readFileSync(join(cap, "hosted.body"), "utf8").trimEnd());

const fixture = {
	generatedBy: "v4/scripts/gen-backup-page-fixture.sh",
	php,
	note:
		"v3's `/backup` page (`modules/Backup/Views/BackupView.php:73-142`), its dry run and its expired-confirm page, " +
		"captured over HTTP from a migrated and seeded SQLite install with `APOTHEKE_CLOCK=\"2026-01-02 10:00:00\"` and " +
		"`TZ=Europe/Athens`. `pages.default` is an empty catalogue (every count 0), `pages.preview` an archive made from " +
		"one item with one photo row whose file is absent (the warning) and a second item added after the archive (so " +
		"\"Now\" and \"In backup\" differ), `pages.expired` a confirm naming no upload (410). `pages.hosted` is a `<main>` " +
		"fragment rendered from `BackupView` with a `Page` stub, not a route: `Restorer::hosted()` is `Writes::onD1()` " +
		"and the capture box has no D1. Two values are normalised, and only these: the session's CSRF token (`<csrf>`) " +
		"and the upload's token in the preview's hidden field (`<id>`, where v4 carries the upload's id — D275). " +
		"`counts` is the state the captures were asked from; `restoreCounts`/`backupCounts` are the two columns the " +
		"preview prints, read out of the captured page.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	clock: "2026-01-02 10:00:00",
	timezone: "Europe/Athens",
	timeFormat: "H:i",
	counts: {
		empty: JSON.parse(readFileSync(join(cap, "counts-empty.json"), "utf8")),
		preview: JSON.parse(readFileSync(join(cap, "counts.json"), "utf8")),
	},
	pages: {
		default: page("default"),
		preview: page("preview"),
		expired: page("expired"),
		hosted: { body: hosted },
	},
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${sources.length} sources, ${Object.keys(fixture.pages).length} pages`);
