#!/usr/bin/env node
// The stored-backups fixture's writer (plan §5 Phase 5 S1, D210). `gen-backups-fixture.sh` has already
// booted v3, laid the backups down, captured every answer into `<cap>/<name>.headers` + `.body`.
// This turns that into `v4/test/fixtures/php-backups.json`.
//
//   node scripts/gen-backups-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <previous|-> <sources…>
//   node scripts/gen-backups-fixture.mjs lay <fixture.json> <data-dir>
//
// **Why the stored bytes are frozen here rather than made again on every capture.** `store()` writes a
// zip whose entry timestamps are the wall clock, so two runs a few seconds apart produce different
// bytes, different part sizes and different sha256s — measured on this box: three runs gave 1549,
// 1549 and 1550. None of that is v3's *answer*; all of it is `ZipArchive::addFile()` reading a temp
// file's mtime. So the bytes `store()` produced once are kept in the fixture (`states.stored.backups[]`
// — the manifest verbatim and the parts base64) and laid back down by `lay` on every later capture,
// which is what makes two captures produce the same file. The first capture of a fresh checkout has no
// `previous`, so it uses the backups it just made; from then on the committed ones are the state.
//
// Nothing is normalised. The ids are the real ones `store()` drew (their six random hex characters are
// data now, not a clock), the sizes and the sha256s are v3's, and `created_at` is the pinned
// `APOTHEKE_CLOCK` — so the answers in this file are compared byte for byte by the spec.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const [, , modeOrCap, ...rest] = process.argv;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer. Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-length",
	"content-disposition",
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
];

const isUtf8 = (bytes) => {
	const text = bytes.toString("utf8");
	return Buffer.from(text, "utf8").equals(bytes) && !text.includes("\u0000");
};

/** `lay <fixture.json> <data-dir>`: put the fixture's own backups back into a fresh data directory. */
if (modeOrCap === "lay") {
	const [fixturePath, dataDir] = rest;
	const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
	for (const backup of fixture.states.stored.backups) {
		const folder = join(dataDir, "backups", backup.id);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "manifest.json"), backup.manifestText);
		backup.parts.forEach((b64, i) => {
			writeFileSync(join(folder, `part-${String(i + 1).padStart(5, "0")}`), Buffer.from(b64, "base64"));
		});
	}
	console.log(
		`laid down ${fixture.states.stored.backups.length} backups: ${fixture.states.stored.backups
			.map((b) => b.id)
			.join(", ")}`,
	);
	process.exit(0);
}

const [cap, out, root, php, previous, ...sources] = [modeOrCap, ...rest];
if (out === undefined) {
	console.error(
		"usage: gen-backups-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <previous|-> <sources…>\n" +
			"       gen-backups-fixture.mjs lay <fixture.json> <data-dir>",
	);
	process.exit(2);
}

const readHeaders = (path) => {
	const text = readFileSync(path, "utf8");
	const wanted = {};
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at === -1) {
			continue;
		}
		const name = line.slice(0, at).trim().toLowerCase();
		if (PINNED.includes(name)) {
			wanted[name] = line.slice(at + 1).trim();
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

// The machine steps sign in and hand back a CSRF token, which is random by design and has nothing to
// do with this surface; they are what made the answers below possible, not answers of their own.
const MACHINE = new Set(["session_admin", "sign_in", "sign_in_desk", "sign_in_admin_again"]);

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line))
	.filter((step) => !MACHINE.has(step.name));

const answers = steps.map((step) => {
	const raw = readFileSync(join(cap, `${step.name}.body`));
	const response = { status: statusOf(join(cap, `${step.name}.headers`)), headers: readHeaders(join(cap, `${step.name}.headers`)) };
	if (isUtf8(raw)) {
		const text = raw.toString("utf8");
		if (text !== "") {
			response.body = text;
		}
	} else {
		response.bodyBase64 = raw.toString("base64");
	}
	const answer = { name: step.name, state: step.state, request: { method: step.method, path: step.path }, response };
	// curl 18 is "transfer closed with … bytes remaining": the answer's headers promise more body than
	// v3 sent, which is what a streaming response does when the generator throws. Nothing else here is
	// allowed to have failed, so the number is pinned rather than tolerated.
	if (step.curlExit !== 0) {
		answer.curlExit = step.curlExit;
	}
	return answer;
});

/**
 * One backup as the fixture keeps it: the manifest v3 wrote, and the parts it wrote beside it. The
 * parts are sliced out of the zip the capture downloaded (`downloadStep`) rather than read back from
 * the data directory, because the last state deletes one of them to measure v3's 410 — and because
 * slicing at the manifest's own sizes is the check that the manifest describes the bytes.
 */
const fromDisk = (id, downloadStep) => {
	const manifestText = readFileSync(join(ids.data, "backups", id, "manifest.json"), "utf8");
	const manifest = JSON.parse(manifestText);
	const zip = readFileSync(join(cap, `${downloadStep}.body`));
	const parts = [];
	let at = 0;
	for (const file of manifest.files) {
		parts.push(zip.subarray(at, at + file.size).toString("base64"));
		at += file.size;
	}
	if (at !== zip.length) {
		throw new Error(`${id}: the manifest's part sizes do not add up to the downloaded zip`);
	}
	return { id, manifest, manifestText, parts };
};

const previousFixture = previous !== undefined && previous !== "-" ? JSON.parse(readFileSync(previous, "utf8")) : null;
const frozen = previousFixture?.states?.stored?.backups ?? null;

// S2's state: what v3's own ZipArchive read back out of the first backup, and the rows the database
// held. Captured once with the frozen bytes and then kept, because the zip is not reproducible — a
// description re-derived from the same parts would be the same file, but the seed has to stay the one
// the zip was made from, not whatever the capture script seeds next.
const writtenNow = existsSync(join(cap, "written.json")) ? JSON.parse(readFileSync(join(cap, "written.json"), "utf8")) : null;
const written = writtenNow ?? previousFixture?.states?.written ?? null;
if (written === null) {
	throw new Error("no written state: the capture produced none and the previous fixture has none");
}

const fixture = {
	generatedBy: "v4/scripts/gen-backups-fixture.sh",
	php,
	clock: "2026-11-12 09:30:00",
	note: "Raw answers of v3's two stored-backup reads — `GET /api/v1/backups` and `GET /api/v1/backups/{id}` — captured over HTTP from a migrated and seeded SQLite install whose backups v3's own `StoredBackups::store()` made. States: `empty` (nothing stored yet) and `stored` (a one-part pre-restore backup, a four-part export at 400-byte parts, plus two folders v3 must not list: one whose manifest's part list does not describe its parts, and one with a part and no manifest). Pinned: status, the headers the app sets, the body bytes and the manifest file, with nothing normalised — the ids are the ones `store()` drew and `created_at` is `APOTHEKE_CLOCK`. The stored bytes are frozen in `states.stored.backups` and laid back down by `lay` on every later capture, because `ZipArchive::addFile()` stamps a temp file's mtime into the zip and two `store()` calls a few seconds apart would otherwise produce different sizes and sha256s. The `download_incomplete` answer is v3's response for a backup whose third part was deleted after it was stored: v3 throws `UserError(410)` from inside a `StreamedResponse`, and what reached the client is recorded here as it came.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	states: {
		empty: { backups: [] },
		written,
		stored: {
			backups: frozen ?? [fromDisk(ids.a, "download_a"), fromDisk(ids.b, "download_b")],
			crafted: [
				{
					id: ids.c,
					why: "a manifest whose part list does not describe its parts (part-00002 named twice)",
				},
				{ id: ids.d, why: "a part with no manifest: a store() that stopped before writing one" },
			],
		},
	},
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
const counts = new Map();
for (const a of answers) {
	counts.set(a.state, (counts.get(a.state) ?? 0) + 1);
}
console.log(
	`wrote ${out}: ${answers.length} answers (${[...counts].map(([k, v]) => `${k} ${v}`).join(", ")}), ` +
		`${sources.length} sources, PHP ${php}, ` +
		`${frozen === null ? "store from this run" : "store kept from the previous fixture"}`,
);
