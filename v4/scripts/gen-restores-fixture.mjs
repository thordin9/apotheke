#!/usr/bin/env node
// The restore-upload fixture's writer (plan §5 Phase 5 S3a, D218). `gen-restores-fixture.sh` has already
// booted v3 and captured every answer into `<cap>/<name>.headers` + `.body`; this turns that into
// `v4/test/fixtures/php-restores.json`.
//
//   node scripts/gen-restores-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// **What is normalised, and nothing else.** The upload's id is 32 random hex characters
// (`bin2hex(random_bytes(16))`), so it becomes `<id>` — in the body, in the `Location` header and in the
// recorded path. Everything else is v3's: the statuses, the headers the app sets, the body bytes
// (including the key order, the `errors.upload` of a 422 and the 8 MiB chunk size the capture pins), and
// the sentences.
//
// The two machine steps (reading a CSRF token, signing in) are not answers: the token is random and the
// sign-in is what made the answers possible.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, out, root, php, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-restores-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer. Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-length",
	"location",
	"retry-after",
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
];

const readHeaders = (path, normalise) => {
	const text = readFileSync(path, "utf8");
	const wanted = {};
	for (const line of text.split(/\r?\n/)) {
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

/** The two ids the capture drew, replaced wherever they appear. */
const NORMALISE = [
	[ids.ok, "<id>"],
	[ids.short, "<short>"],
];

const normalise = (text) => NORMALISE.reduce((carry, [real, placeholder]) => carry.split(real).join(placeholder), text);

const MACHINE = new Set(["session_admin", "sign_in", "sign_in_viewer"]);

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
			// The chunk body is one shape for every step that sends one; the field name is what the
			// `chunk_noField` answer is about, so both are recorded.
			...(step.path.includes("/chunks/")
				? { multipart: { field: step.name === "chunk_noField" ? "other" : "chunk", bytes: "abcd" } }
				: {}),
		},
		response,
	};
});

const fixture = {
	generatedBy: "v4/scripts/gen-restores-fixture.sh",
	php,
	note:
		"Raw answers of v3's four restore-upload routes — `POST /api/v1/restores`, `GET` and `DELETE /api/v1/restores/{id}`, `POST /api/v1/restores/{id}/chunks/{n}` — captured over HTTP from a migrated and seeded SQLite install. States: `none` (nothing uploaded), `created` (an upload of 4 bytes, one 4-byte chunk sent), `short` (an upload of 10 bytes, one 4-byte chunk sent), `gone` (deleted). The server was started with `upload_max_filesize=8M` and `post_max_size=20M`, so `chunk_size` is v3's own `effectiveChunk()` answer, 8 MiB — the same number v4 derives from `MAX_UPLOAD_MB=20`. Normalised: the upload's random 32-hex id becomes `<id>` (or `<short>` for the second upload) in the body, the `Location` header and the path, and nothing else. `finish` and `confirm` answer 501 in v4 and were not captured: they are S3b and S3c.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${out}: ${answers.length} answers, ${sources.length} sources, PHP ${php}`);
