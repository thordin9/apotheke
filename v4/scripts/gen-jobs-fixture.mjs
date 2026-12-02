#!/usr/bin/env node
// The jobs fixture's writer (plan §5 Phase 5 S6a, D241). `gen-jobs-fixture.sh` has already booted v3,
// inserted the five rows and captured every answer into `<cap>/<name>.headers` + `.body`; this turns
// that into `v4/test/fixtures/php-jobs.json`.
//
//   node scripts/gen-jobs-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// **Nothing is normalised.** The job ids are deterministic on a fresh install — the `jobs` table is
// empty after `apotheke:seed`, and the capture inserts five rows in a fixed order — so the bodies are
// v3's bytes, ids included, and the spec compares them as they are. The two machine steps (reading a
// CSRF token, signing in) are not answers: the token is random and the sign-in is what made the
// answers possible.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, out, root, php, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-jobs-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the answer. Date, Connection, Host and `X-Powered-By` are the server's. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-length",
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
];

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

const MACHINE = new Set(["session_admin", "sign_in", "sign_in_ed", "sign_in_eli", "sign_in_vera"]);

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line))
	.filter((step) => !MACHINE.has(step.name));

const answers = steps.map((step) => {
	const headers = readHeaders(join(cap, `${step.name}.headers`));
	const body = readFileSync(join(cap, `${step.name}.body`), "utf8");
	const response = { status: statusOf(join(cap, `${step.name}.headers`)), headers };
	if (body !== "") {
		response.body = body;
	}
	return {
		name: step.name,
		state: step.state,
		request: { method: step.method, path: step.path },
		response,
	};
});

const fixture = {
	generatedBy: "v4/scripts/gen-jobs-fixture.sh",
	php,
	note:
		"Raw answers of v3's `GET /api/v1/jobs/{id}` (`modules/Auth/Controllers/Api/JobsController.php:20-32`), captured over HTTP from a migrated and seeded SQLite install with six rows in `jobs` — `import.commit` queued by `ed`, `import.commit` done, `import.commit` failed by `admin` with the runner's fixed internal-error sentence, `backup.restore` (a type absent from `Services::jobPermissions()`), `import.commit` failed and started by `vera`, and `restore.confirm` queued. Accounts: `admin` (admin), `ed` and `eli` (editor — both hold `import`), `vera` (viewer). Nothing is normalised: job ids are deterministic on a fresh install, so the bodies are compared byte for byte. The five 404s (`missing row`, `type with no permission`, `role lacks it`, `neither starter nor admin`, and the starter whose own role lacks the permission) share one answer, which is the rule this fixture exists to pin.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${out}: ${answers.length} answers, ${sources.length} sources, PHP ${php}`);
