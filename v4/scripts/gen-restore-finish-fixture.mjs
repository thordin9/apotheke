#!/usr/bin/env node
// The restore-finish fixture's writer (plan §5 Phase 5 S3b, D223). `gen-restore-finish-fixture.sh` has
// already booted v3, made the archives, captured every HTTP answer into `<cap>/<name>.headers` +
// `.body` and asked v3's `Restorer::open()` directly for the refusals no request can reach; this turns
// that into `v4/test/fixtures/php-restore-finish.json`.
//
//   node scripts/gen-restore-finish-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// **What is normalised, and nothing else.** The upload's 32-hex id (`bin2hex(random_bytes(16))`) and
// the timestamp `backup.json` carries (`APOTHEKE_CLOCK`, so it is reproducible but still a clock
// reading) become `<id>` and `<datetime>`. The archives are carried as base64, not normalised: they
// are v3's bytes, and the point of carrying them is that the reader meets v3's writer.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, out, root, php, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-restore-finish-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer. Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-length",
	"retry-after",
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
];

const readHeaders = (path, normalise) => {
	const wanted = {};
	for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) {
			continue;
		}
		const name = line.slice(0, at).trim().toLowerCase();
		if (PINNED.includes(name)) {
			wanted[name] = normalise(line.slice(at + 1).trim());
		}
	}
	return Object.fromEntries(Object.keys(wanted).sort().map((name) => [name, wanted[name]]));
};

const statusOf = (path) => {
	const line = readFileSync(path, "utf8").split(/\r?\n/, 1)[0];
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(line)?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${path}: no status line`);
	}
	return status;
};

const ids = JSON.parse(readFileSync(join(cap, "ids.json"), "utf8"));

const NORMALISE = [
	[ids.clock, "<datetime>"],
	[ids.good, "<id>"],
	[ids.warn, "<warn>"],
	[ids.bad, "<bad>"],
	[ids.mismatch, "<mismatch>"],
	[ids.short, "<short>"],
	[ids.done, "<done>"],
];

const normalise = (text) => NORMALISE.reduce((carry, [real, placeholder]) => carry.split(real).join(placeholder), text);

/** Steps that are machinery rather than answers: the token read, the sign-ins, and S3c's confirm. */
const MACHINE = new Set(["session_admin", "sign_in", "session_admin2", "sign_in_after", "sign_in_viewer", "confirm_done"]);

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line))
	.filter((step) => !MACHINE.has(step.name));

const answers = steps.map((step) => {
	const headers = readHeaders(join(cap, `${step.name}.headers`), normalise);
	const body = normalise(readFileSync(join(cap, `${step.name}.body`), "utf8"));
	const response = { status: statusOf(join(cap, `${step.name}.headers`)), headers };
	if (body !== "") {
		response.body = body;
	}
	return {
		name: step.name,
		state: step.state,
		request: {
			method: step.method,
			path: normalise(step.path),
			...(step.path.includes("/chunks/") ? { multipart: { field: "chunk" } } : {}),
		},
		response,
	};
});

/** `Restorer::open()` on the crafted archives: v3's sentence, with no HTTP status in front of it. */
const direct = readFileSync(join(cap, "direct.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line));

const zips = {};
for (const name of ["good", "warn", "badname", "dupe", "huge", "big"]) {
	zips[name] = readFileSync(join(cap, `${name}.zip`)).toString("base64");
}

const fixture = {
	generatedBy: "v4/scripts/gen-restore-finish-fixture.sh",
	php,
	note:
		"v3's answers for the restore dry run (`POST /api/v1/restores/{id}/finish`) and for the refusals `Restorer::open()` gives on archives the app never writes. The 200s were captured over HTTP from a migrated, seeded and catalogued SQLite install whose `backup.json` `created_at` is pinned with `APOTHEKE_CLOCK`; `warn` is the same backup with one photo and one attachment deleted by v3's own `ZipArchive`. `direct` is `Restorer::open()` called on the crafted archives (a name the backup never writes, a name twice, an entry past `MAX_ENTRY`, entries whose declared sizes pass `MAX_UNPACKED`) — the sentences are v3's, produced by v3's class, but no request produces them. `MAX_ENTRIES` is not among them: more than 65,535 entries cannot be written without zip64, which v4 refuses by name. Normalised: the upload's random 32-hex id and the pinned timestamp, and nothing else. The archives are base64 of v3's bytes.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	clock: ids.clock,
	size: Number(ids.size),
	sha256: ids.sha256,
	zips,
	answers,
	direct,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${out}: ${answers.length} answers, ${direct.length} direct, 6 archives, ${sources.length} sources, PHP ${php}`);
