#!/usr/bin/env node
// The `/register` fixture's writer (plan §5 Phase 7 P7.4, D548): `gen-register-fixture.sh` has already
// booted v3 and captured the page, the five refusals and the two redirects; this turns them into
// `v4/test/fixtures/php-register.json`.
//
//   node scripts/gen-register-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>
//
// The capture directory's `tokens` file names every CSRF token the run minted (one per visitor jar), so
// each one is normalised to `<csrf>`; every other byte is the oracle.
//
// The one normalisation is the CSRF token, as everywhere else (`<csrf>`): it is random per boot and
// v4 mints its own. The session cookie a successful registration sets is recorded as its presence —
// `setCookie` — because its value is random too; the redirect's `Location` and every page's bytes are
// the oracle.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , cap, outJson, root, php, ...sources] = process.argv;
if (outJson === undefined) {
	console.error("usage: gen-register-fixture.mjs <cap-dir> <out.json> <repo-root> <php> <sources…>");
	process.exit(2);
}

const tokens = readFileSync(join(cap, "tokens"), "utf8")
	.split("\n")
	.map((line) => line.trim())
	.filter((line) => line !== "");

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

const normalise = (text) => tokens.reduce((out, token) => out.split(token).join("<csrf>"), text);

const NAMES = [
	"closed",
	"open",
	"head",
	"openApproved",
	"signedIn",
	"badName",
	"mismatch",
	"short",
	"taken",
	"active",
	"throttled",
	"pending",
	"csrf",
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
				body: normalise(readFileSync(join(cap, `${name}.body`), "utf8")),
			},
		];
	}),
);

const fixture = {
	generatedBy: "v4/scripts/gen-register-fixture.sh",
	php,
	note:
		"v3's `/register` page and every answer its POST has (modules/Auth/Controllers/SignInController.php:50-83, " +
		"registerPage :120-133), captured over HTTP from a migrated and seeded SQLite install, with every asset's " +
		"mtime pinned to 0 so the `?v=` keys are a function of the committed bytes. `closed` is the seeded state " +
		"(auth_register_disabled is v3's default true); `open`/`head`/`openApproved` a visitor with consent " +
		"(openApproved has approval on, so the hint gains its second sentence); `signedIn` an admin's 303 to /; " +
		"`badName`, `mismatch`, `short` and `taken` the four 422s, each the page again with v3's message and the name " +
		"echoed; `active` a valid POST with approval off (303 /?done=welcome, and the session cookie the sign-in " +
		"sets); `pending` a valid POST with approval on (303 /login?registered=pending); `csrf` a POST with no token " +
		"(419); `throttled` the sixth POST in the hour from one address (429). The limiter counts per address and " +
		"this box has one, so its rows are cleared between the groups that need a fresh count. One value is " +
		"normalised, the CSRF token (`<csrf>`); a Set-Cookie's presence is recorded as `setCookie` rather than its " +
		"value, which is random per boot.",
	sources: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(join(root, file)))])),
	answers,
};

writeFileSync(outJson, `${JSON.stringify(fixture, null, "\t")}\n`);
console.log(`wrote ${outJson}: ${sources.length} sources, ${NAMES.length} answers`);
