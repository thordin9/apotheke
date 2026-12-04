#!/usr/bin/env node
// The media fixture's writer (plan §5 S2.2a, D402). `gen-media-fixture.sh` has already booted v3,
// written the served files with a pinned mtime and captured every answer into
// `<cap>/<slug>.headers` + `.body`; this turns that into `v4/test/fixtures/php-media.json`, with the
// SHA-256 of every source it was derived from.
//
//   node scripts/gen-media-fixture.mjs <cap-dir> <out.json> <repo-root> <php-version> <nameA> <nameB> <nameC> <sources…>
//
// What is pinned, per answer: the status, **every** header the app sends (the client's and the SAPI's
// are dropped: date, connection, transfer-encoding, x-powered-by, host, set-cookie) and the body by
// its length and SHA-256 — the bytes here are a pattern, not an image, and a digest is the exact
// comparison without a 5 KB blob in a text fixture.
//
// The files are recorded too: each name's directory, length, digest and the mtime the capture pinned.
// That is what lets a test put the same bytes into `MemoryBlobs` and report the same `uploadedAt`.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, out, root, php, nameA, nameB, nameC, ...sources] = process.argv;
if (out === undefined) {
	console.error(
		"usage: gen-media-fixture.mjs <cap-dir> <out.json> <repo-root> <php-version> <nameA> <nameB> <nameC> <sources…>",
	);
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Headers that are the client's or the SAPI's, not the app's answer. */
const DROPPED = new Set([
	"date",
	"connection",
	"transfer-encoding",
	"x-powered-by",
	"host",
	"set-cookie",
	"keep-alive",
]);

const readHeaders = (path) => {
	const text = readFileSync(path, "utf8");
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

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line));

const answers = steps.map((step) => {
	const headersFile = readFileSync(join(cap, `${step.slug}.headers`), "utf8");
	const statusLine = headersFile.split(/\r?\n/, 1)[0];
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine)?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.slug}: no status line`);
	}
	// curl creates no body file for a 304 (there is no body to write), so a missing one is zero bytes.
	const bodyPath = join(cap, `${step.slug}.body`);
	const body = existsSync(bodyPath) ? readFileSync(bodyPath) : Buffer.alloc(0);
	return {
		state: step.state,
		request: { method: step.method, path: step.path, sent: step.sent ?? {} },
		response: {
			status,
			headers: readHeaders(join(cap, `${step.slug}.headers`)),
			bodyLength: body.length,
			bodySha256: sha256(body),
		},
	};
});

/** The bytes the capture wrote, by directory and name, so a test can reproduce the store exactly. */
const files = {
	full: { dir: "images", name: `${nameA}.jpg`, mtime: 1700000000 },
	thumb: { dir: "thumbs", name: `${nameA}.jpg`, mtime: 1700000000 },
	thumbOnly: { dir: "thumbs", name: `${nameB}.jpg`, mtime: 1700000000 },
	empty: { dir: "images", name: `${nameC}.jpg`, mtime: 1700000000 },
};
for (const [label, file] of Object.entries(files)) {
	const bytes = readFileSync(join(cap, "data", file.dir, file.name));
	files[label] = {
		...file,
		bytes: bytes.length,
		sha256: sha256(bytes),
		// The pattern the shell wrote, restated so the test can rebuild the bytes without the capture dir.
		pattern: "(i * 7) % 251",
	};
}

const fixture = {
	generatedBy: "v4/scripts/gen-media-fixture.sh",
	php,
	note: "Raw answers of v3's two media routes — `GET|HEAD /media/{full|thumb}/{32hex}.jpg` — captured over HTTP from a migrated, seeded and signed-in SQLite install, with every served file's mtime pinned to 1700000000 so the ETag `\"<name>-<seconds>\"` is reproducible digit for digit. Pinned per answer: the status, every response header the app sends (the client's and the SAPI's are dropped: date, connection, transfer-encoding, x-powered-by, host, set-cookie) and the body by length and SHA-256. The bytes are a deterministic pattern (`(i * 7) % 251`), not an image: serving reads bytes and needs no decoder. The signed-out case is the permission filter's 401 arm, not the controller.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	files,
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${answers.length} answers, ${sources.length} sources, PHP ${php} ` +
		`(statuses ${[...new Set(answers.map((a) => a.response.status))].sort().join(",")})`,
);
