#!/usr/bin/env node
// The `/upload/check` fixture's writer (plan §5 Phase 7 P7.3, D548):
// `gen-upload-check-fixture.sh` has already booted v3 and captured every answer; this turns them into
// `v4/test/fixtures/php-upload-check.json`.
//
//   node scripts/gen-upload-check-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// What is kept, and what is dropped:
//   * every header v3 sent, except the transport's own (`date`, `host`, `connection`, `x-powered-by`)
//     and `content-length`, which describes the bytes rather than the answer — v4 measures no
//     `Content-Length` of its own on a worker;
//   * `setCookie`, as a boolean: "starts no session" is the property, and the cookie's value is random
//     per boot, so a captured string would not compare;
//   * the body, verbatim. Every 204 and the plain 401 have none; the /api refusals are problem+json
//     whose text is v3's sentence, and that is the half a shape-guess gets wrong.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-upload-check-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const DROPPED = ["date", "host", "connection", "x-powered-by", "content-length"];

const readHeaders = (path) => {
	const kept = {};
	let setCookie = false;
	for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) continue;
		const name = line.slice(0, at).trim().toLowerCase();
		if (name === "set-cookie") {
			setCookie = true;
			continue;
		}
		if (DROPPED.includes(name) || kept[name] !== undefined) continue;
		kept[name] = line.slice(at + 1).trim();
	}
	return { headers: Object.fromEntries(Object.keys(kept).sort().map((name) => [name, kept[name]])), setCookie };
};

const statusOf = (path) => {
	const line = readFileSync(path, "utf8").split(/\r?\n/, 1)[0] ?? "";
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(line)?.[1] ?? 0);
	if (status === 0) throw new Error(`${path}: no status line`);
	return status;
};

const NAMES = [
	"signedOut",
	"signedIn",
	"signedInViewer",
	"apiTooLarge",
	"apiAtLimit",
	"apiOverByLimit",
	"apiNoLength",
	"apiNotDecimal",
	"apiSignedIn",
	"pageTooLarge",
];

const answers = Object.fromEntries(
	NAMES.map((name) => {
		const { headers, setCookie } = readHeaders(join(cap, `${name}.headers`));
		return [
			name,
			{
				status: statusOf(join(cap, `${name}.headers`)),
				setCookie,
				headers,
				body: readFileSync(join(cap, `${name}.body`), "utf8"),
			},
		];
	}),
);

const fixture = {
	generatedBy: "v4/scripts/gen-upload-check-fixture.sh",
	php,
	note:
		"v3's answers to GET /upload/check (modules/Core/Controllers/UploadCheckController.php:29-60), captured over " +
		"HTTP from a migrated and seeded SQLite install. `signedOut` is nobody, `signedIn` the admin, " +
		"`signedInViewer` a viewer without the `backup` permission (204: only \"Not signed in\" is a 401). The `api*` " +
		"answers carry X-Forwarded-Uri naming an /api path — `apiTooLarge` with a query, which v3 splits off — and " +
		"X-Apotheke-Body-Length naming the declared size: 100000 is over, 65537 is over by one, 65536 is at the bound " +
		"(401), absent and `1e5` are not decimals (401). `apiSignedIn` is a signed-in request that declares an /api URI " +
		"and a large body: the gate answers 204 before the /api branch. `pageTooLarge` is a page path with a large " +
		"declared length — the length is only asked about under /api. Every transport header (date, host, connection, " +
		"x-powered-by), content-length and the Set-Cookie value are dropped; `setCookie` records whether one was sent, " +
		"and none of these answers starts a session.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	answers,
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${sources.length} sources, ${NAMES.length} answers`);
