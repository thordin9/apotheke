#!/usr/bin/env node
// The branding fixture's writer (plan §5 Phase 2, D200). `gen-branding-fixture.sh` has already booted
// v3, set the three states and captured every answer into `<cap>/<slug>.headers` + `.body`; this turns
// that into `v4/test/fixtures/php-branding.json`, with the SHA-256 of every source it was derived from.
//
//   node scripts/gen-branding-fixture.mjs <cap-dir> <out.json> <repo-root> <php-version> <sources…>
//
// Two things are done here and nothing else:
//
//   * the headers that are the answer are picked out of the response — content-type, cache-control,
//     content-length (only when v3 set one: `/favicon.ico` and `/brand/{file}` do, the CSS and the
//     manifest do not), content-security-policy, x-content-type-options, x-frame-options and
//     referrer-policy. Date, Connection, Host and `X-Powered-By` are the server's, not the app's;
//   * a **bundled** asset's `?v=` becomes `<v>`. It is `substr(md5(filemtime . filesize), 0, 8)` over a
//     file whose timestamp is a property of a checkout, not of the answer. A brand file's `?v=` is left
//     as it is — it is `Branding::version()`, md5 over state this fixture pins, and normalising it away
//     would leave the one function under test unmeasured.
//
// A body that is not valid UTF-8 (the PNGs, the .ico) is stored base64, so the file stays a text fixture
// and a byte comparison is still exact.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, out, root, php, ...sources] = process.argv;
if (out === undefined) {
	console.error("usage: gen-branding-fixture.mjs <cap-dir> <out.json> <repo-root> <php-version> <sources…>");
	process.exit(2);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The headers that are the app's answer. Everything else in the dump is the client or the server. */
const PINNED = [
	"content-type",
	"cache-control",
	"content-length",
	"content-security-policy",
	"x-content-type-options",
	"x-frame-options",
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

/**
 * Both cache busters become `<v>`: `/assets/<file>?v=<8 hex>` hashes the file's own timestamp, and
 * `/brand/<file>?v=<8 hex>` hashes a stored file's mtime, which R2 assigns — a test cannot ask for
 * 1700000000. v3's own golden normalises both the same way. The brand buster is not lost by this: the
 * writer records each state's real values in `states.<state>.busters`, and the spec pins
 * `BrandStore.version()` against them with a stub that reports the pinned age and size.
 */
const normalise = (text) =>
	text
		.replace(/\/assets\/([A-Za-z0-9._-]+)\?v=[0-9a-f]{8,}/g, "/assets/$1?v=<v>")
		.replace(/\/brand\/([A-Za-z0-9._-]+)\?v=[0-9a-f]{8}/g, "/brand/$1?v=<v>");

const isUtf8 = (bytes) => {
	const text = bytes.toString("utf8");
	return Buffer.from(text, "utf8").equals(bytes) && !text.includes("\u0000");
};

const steps = readFileSync(join(cap, "steps.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line));

const answers = steps.map((step) => {
	const headers = readHeaders(join(cap, `${step.slug}.headers`));
	const raw = readFileSync(join(cap, `${step.slug}.body`));
	const response = { status: 0, headers };
	const statusLine = readFileSync(join(cap, `${step.slug}.headers`), "utf8").split(/\r?\n/, 1)[0];
	const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine)?.[1] ?? 0);
	if (status === 0) {
		throw new Error(`${step.slug}: no status line`);
	}
	response.status = status;
	if (isUtf8(raw)) {
		response.body = normalise(raw.toString("utf8"));
	} else {
		response.bodyBase64 = raw.toString("base64");
	}
	return { state: step.state, request: { method: step.method, path: step.path }, response };
});

/**
 * `{ <state>: { settings, busters } }`. `settings` is what the capture wrote to the database before the
 * state (the JSON text `SettingsService` stores, value for value), `busters` the brand `?v=` values it
 * saw, and nothing else: a reader who wants the answers reads `answers`.
 */
const states = Object.fromEntries(
	Object.entries(JSON.parse(readFileSync(join(cap, "states.json"), "utf8"))).map(([name, settings]) => [
		name,
		{ settings, busters: {} },
	]),
);

// The `?v=` values the normaliser replaced, per state, read off the manifest before it was normalised:
// the real Branding::version() answers, which the spec pins against a stub store.
for (const [state, answersOfState] of Object.entries(
	answers.reduce((all, a) => {
		(all[a.state] ??= []).push(a);
		return all;
	}, {}),
)) {
	const manifest = answersOfState.find((a) => a.request.path === "/manifest.webmanifest");
	const busters = {};
	const raw = readFileSync(join(cap, `${steps.find((s) => s.state === state && s.path === "/manifest.webmanifest").slug}.body`), "utf8");
	for (const m of raw.matchAll(/\/brand\/([A-Za-z0-9._-]+)\?v=([0-9a-f]{8})/g)) {
		busters[m[1]] = m[2];
	}
	if (manifest === undefined) {
		throw new Error(`${state}: no manifest answer`);
	}
	states[state].busters = busters;
}

const fixture = {
	generatedBy: "v4/scripts/gen-branding-fixture.sh",
	php,
	note: "Raw answers of v3's five public branding paths — `/theme.css`, `/labels.css`, `/manifest.webmanifest`, `/favicon.ico` and `/brand/{file}` — captured over HTTP from a migrated and seeded SQLite install, in the three states tests/Unit/Ci4BrandingHttpTest.php covers: no brand file, an SVG logo, a PNG logo. Pinned: status, the headers the app sets (content-type, cache-control, content-length where v3 sets one, the page security set) and the body bytes. Normalised, and only this: both cache busters become `<v>` — a bundled asset's `?v=` hashes the asset file's own timestamp, and a brand file's hashes a stored file's mtime, which R2 assigns and a test cannot ask for (v3's own golden normalises both). The real brand busters are kept in `states.<state>.busters`, and the spec pins `BrandStore.version()` against them with a stub store that reports the pinned age and size. The brand files' mtime is 1700000000 (v3's own golden touches the same second) and the PNGs are generated by scripts/branding-fixture-png.php, so two runs of the capture produce the same file.",
	sources: Object.fromEntries(
		sources.map((file) => [file, sha256(readFileSync(join(root, file)))]),
	),
	states,
	answers,
};

writeFileSync(out, `${JSON.stringify(fixture, null, "\t")}\n`);
const counts = new Map();
for (const a of answers) {
	counts.set(a.state, (counts.get(a.state) ?? 0) + 1);
}
console.log(
	`wrote ${out}: ${answers.length} answers (${[...counts].map(([k, v]) => `${k} ${v}`).join(", ")}), ` +
		`${sources.length} sources, PHP ${php}`,
);
