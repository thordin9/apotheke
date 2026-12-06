#!/usr/bin/env node
// The restore-media fixture's writer (plan §5 Phase 5 S3e, D276). `gen-restore-media-fixture.sh` has
// already written v3's media and rows, captured v3's own `GET /backup.zip`, made the two named edits,
// run v3's own `php bin/restore.php --yes` into a second install and inventoried what that restore
// left behind; this turns that into `v4/test/fixtures/php-restore-media.json`.
//
//   node scripts/gen-restore-media-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// What is kept, and why:
//   * the archive's **bytes**, base64 — this is the one fixture whose zip is an input rather than an
//     answer (v4 restores it), so unlike `php-backup-download.json` it cannot be reduced to entries;
//   * what a zip reader sees of it (name, method, size, crc32, sha256), so a case can assert the
//     archive v4 was handed is the one v3 made;
//   * v3's own answer: the `Restored:` line, the `warning:` lines and the photo count on it;
//   * the directory v3's restore left: every media key with its sha256. This is the oracle for the
//     objects v4 must write — including the thumbnail D276 says must **not** be written, which v3's
//     own restore did write (it drew it) and which the fixture therefore carries as `drawnByV3`.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-restore-media-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (name) => readFileSync(join(cap, name));

const archive = read("archive.zip");
const entries = JSON.parse(readFileSync(join(cap, "entries.json"), "utf8"));
const inventory = JSON.parse(readFileSync(join(cap, "inventory.json"), "utf8"));
const edits = JSON.parse(readFileSync(join(cap, "edits.json"), "utf8"));
const out = readFileSync(join(cap, "restore.out"), "utf8");

const lines = out.split(/\r?\n/).filter((line) => line !== "");
const restored = lines.find((line) => line.startsWith("Restored: "));
if (restored === undefined) {
	throw new Error("v3's restore printed no `Restored:` line — nothing to compare");
}
const warnings = lines
	.filter((line) => line.startsWith("  warning: "))
	.map((line) => line.slice("  warning: ".length));
// `Backups::summaryText()` ends with `N photos` (`Backups.php:156-168`).
const photos = Number(/(\d+) photos$/.exec(restored)?.[1] ?? Number.NaN);
if (Number.isNaN(photos)) {
	throw new Error(`no photo count in ${JSON.stringify(restored)}`);
}

const fixture = {
	generatedBy: "v4/scripts/gen-restore-media-fixture.sh",
	php,
	note:
		"v3's own restore (`modules/Backup/Restorer.php`, `restorePhotos()` `:1109`, `restoreAttachments()` " +
		"`:1184`, `restoreOriginals()` `:1223`, `linkOriginals()` `:1057`) of a real v3 archive: `archive` is " +
		"`Backups::create()`'s zip over the files and rows `v4/scripts/restore-media-state.php` wrote, with two " +
		"edits `edits` names; `v3` is what `php bin/restore.php --yes` printed; `inventory` is every media key " +
		"that restore left in the target's data directory, with its sha256. The clock is pinned to the stored " +
		"form (`2026-01-02 10:00:00`, `TZ=UTC`). `v3.photos` counts the photos that passed the JPEG check; a " +
		"`thumbs/` entry in `inventory` is one v3 **drew** — D276 says this build does not, so `drawnByV3` " +
		"names them and a case asserts they are absent instead. One divergence, listed rather than " +
		"smoothed: the capture's restore is `php bin/restore.php --yes`, a CLI process with no " +
		"session, so v3's `Services::settings()` answered nobody there and the seven sign-in keys " +
		"`backup.json` carries (`auth_guest_disabled`, `auth_register_disabled`, " +
		"`auth_register_role`, `auth_register_approval`, `session_days`, `session_idle_hours`, " +
		"`trust_proxy`) stayed as the target had them — those rows are not an oracle for them. v4's " +
		"queued restore imports them when the account the job row names is an admin when the job " +
		"runs (`S3f-a`, D529), which is what v3's own self-host did by confirming inside the " +
		"request; every other setting is compared as the archive carries it.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	clock: "2026-01-02 10:00:00",
	edits,
	archive: {
		bytes: archive.length,
		sha256: sha256(archive),
		base64: archive.toString("base64"),
	},
	entries: entries.entries,
	index_json: entries.index_json,
	v3: { restored, photos, warnings },
	inventory,
	/**
	 * The thumbnails v3 drew because the archive had none. D276: v4 writes no thumbnail it did not
	 * copy, so these keys must be absent after a v4 restore and one warning must say so.
	 */
	drawnByV3: (() => {
		const inArchive = new Set(
			entries.entries.filter((entry) => entry.name.startsWith("thumbs/")).map((entry) => entry.name),
		);
		return Object.keys(inventory).filter((key) => key.startsWith("thumbs/") && !inArchive.has(key));
	})(),
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${outJson}: ${sources.length} sources, ${archive.length} bytes, ${entries.entries.length} entries, ` +
		`${photos} photos, ${warnings.length} warnings, ${Object.keys(inventory).length} objects`,
);
