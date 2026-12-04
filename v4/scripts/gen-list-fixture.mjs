#!/usr/bin/env node
// The list fixture's writer and checker (plan §5 S2.2b). `gen-list-fixture.sh` has already booted v3,
// inserted the dataset and captured every answer into `<cap>/<state>.headers` + `.body`; this turns
// that into `v4/test/fixtures/php-list.json` with the SHA-256 of every source it was derived from.
//
//   node scripts/gen-list-fixture.mjs write <cap-dir> <out.json> <repo-root> <php-version> <version> <sources…>
//   node scripts/gen-list-fixture.mjs check <out.json> <repo-root> <sources…>
//
// Two values are normalised out of every page, and only two: the session's CSRF token (the page prints
// it in the meta tag and in five hidden fields, and it differs on every capture) and the version the
// footer prints (`v4.0.0-dev` here, whatever `VERSION` says in the tree that generated it). Everything
// else is the app's own bytes.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Headers that are the client's or the SAPI's, not the app's answer. */
const DROPPED = new Set(["date", "connection", "transfer-encoding", "x-powered-by", "host", "set-cookie", "keep-alive"]);

const readHeaders = (text) => {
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

const mode = process.argv[2];

if (mode === "check") {
	const [, , , out, root, ...sources] = process.argv;
	const fixture = JSON.parse(readFileSync(out, "utf8"));
	let bad = 0;
	for (const file of sources) {
		const want = fixture.sources[file];
		const have = sha256(readFileSync(join(root, file)));
		if (want === undefined) {
			console.error(`${file}: not recorded in ${out} — regenerate it`);
			bad += 1;
		} else if (want !== have) {
			console.error(`${file}: changed since ${out} was generated — regenerate it`);
			bad += 1;
		}
	}
	const extra = Object.keys(fixture.sources).filter((file) => !sources.includes(file));
	for (const file of extra) {
		console.error(`${file}: in the fixture but no longer listed as a source — regenerate it`);
		bad += 1;
	}
	if (bad > 0) {
		process.exit(1);
	}
	console.log(`php-list.json: ${sources.length} sources unchanged`);
	process.exit(0);
}

if (mode !== "write") {
	console.error("usage: gen-list-fixture.mjs write|check …");
	process.exit(2);
}

const [, , , cap, out, root, php, version, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-list-fixture.mjs write <cap-dir> <out.json> <repo-root> <php> <version> <sources…>");
	process.exit(2);
}

const token = readFileSync(join(cap, "csrf.txt"), "utf8");
const normalise = (text) =>
	text.split(token).join("<csrf>").split(`>v${version}<`).join(">v<version><");

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line));

const answers = {};
for (const step of steps) {
	const headersText = readFileSync(join(cap, `${step.state}.headers`), "utf8");
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(headersText.split(/\r?\n/, 1)[0])?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.state}: no status line`);
	}
	const headers = readHeaders(headersText);
	const bodyPath = join(cap, `${step.state}.body`);
	const raw = existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : "";
	answers[step.state] = {
		path: step.path,
		status,
		headers,
		contentType: headers["content-type"] ?? "",
		cacheControl: headers["cache-control"] ?? "",
		...(headers.pragma === undefined ? {} : { pragma: headers.pragma }),
		...(headers.expires === undefined ? {} : { expires: headers.expires }),
		body: normalise(raw),
	};
}

const exported = JSON.parse(readFileSync(join(cap, "export.json"), "utf8")).settings;
/** The settings this page's bytes are a function of; every other key is some other page's. */
const WANTED = [
	"app_name",
	"app_tagline",
	"default_sort",
	"list_view",
	"page_size",
	"recent_limit",
	"recent_scope",
	"search_typos",
	"overview_open",
	"expiry_soon_days",
	"currency",
	"currency_position",
	"money_format",
	"timezone",
];
const settings = Object.fromEntries(WANTED.filter((key) => key in exported).map((key) => [key, exported[key]]));

const fixture = {
	generatedBy: "v4/scripts/gen-list-fixture.sh",
	php,
	note:
		"Raw answers of v3's list and overview — `GET /` (ten states), its fetch arm and `GET /stats` — captured " +
		"over HTTP from a migrated, seeded and signed-in SQLite install with `APOTHEKE_CLOCK=2026-06-15 09:00:00`, " +
		"`PAGE_SIZE=4` and assets' mtimes pinned to 0. The dataset is `tests/Modules/Catalog/CatalogTest.php`'s six " +
		"items, inserted by `list-fixture-state.php` and recorded verbatim in `dataset` so the v4 test starts from the " +
		"same rows. Normalised out of every page: the CSRF token (`<csrf>`) and the version the footer prints " +
		"(`<version>`).",
	environment: {
		publicBase: readFileSync(join(cap, "base.txt"), "utf8"),
		pageSize: Number(process.env.PAGE_SIZE),
		clock: "2026-06-15T09:00:00Z",
		timezone: "UTC",
		engine: readFileSync(join(cap, "engine.txt"), "utf8"),
	},
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	dataset: JSON.parse(readFileSync(join(cap, "dataset.json"), "utf8")),
	settings,
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(
	`wrote ${out}: ${Object.keys(answers).length} answers, ${sources.length} sources, PHP ${php}, engine ` +
		`${fixture.environment.engine}, ${fixture.dataset.items.length} items`,
);
