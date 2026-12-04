#!/usr/bin/env node
// The two lists of generators must be the same list (plan D296, D345).
//
// `package.json`'s `fixtures:check` names every generator the gate runs, and `fixtures-capture.sh`
// names the ones `npm run fixtures:capture` regenerates. D296 found the second list six short: a
// regeneration would have refreshed twelve of eighteen fixtures and left six stale with no warning,
// because nothing compared the lists. This compares them, by set, in both directions.
//
//     node scripts/check-capture-list.mjs              # the real tree
//     node scripts/check-capture-list.mjs --self-test  # only the cases
//
// A self-test runs first on every invocation, so a parser that stops reading the file fails here
// rather than passing.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** The generator names in a `fixtures:check` command line: every `gen-*.sh` it runs. */
export function fromCheck(text) {
	return new Set(text.match(/gen-[a-z0-9-]+/g) ?? []);
}

/**
 * The generator names in `fixtures-capture.sh`'s loop. It reads the `for gen in …; do` header only —
 * a name mentioned in a comment is prose, not a list entry — so the loop is the thing parsed.
 */
export function fromCapture(text) {
	const start = text.indexOf("for gen in ");
	if (start === -1) {
		return new Set();
	}
	const end = text.indexOf(" do", start);
	if (end === -1) {
		return new Set();
	}
	const body = text.slice(start, end).replace(/\\\r?\n/g, " ");
	return new Set(body.match(/gen-[a-z0-9-]+/g) ?? []);
}

/** What each list is missing, so the message says which way the drift runs. */
export function compare(check, capture) {
	return {
		missingFromCapture: [...check].filter((one) => !capture.has(one)).sort(),
		missingFromCheck: [...capture].filter((one) => !check.has(one)).sort(),
	};
}

function selfTest() {
	const cases = [
		[
			"the check line yields every generator it runs",
			[...fromCheck("bash scripts/gen-a-fixture.sh --check && bash scripts/gen-b-fixture.sh --check")].sort(),
			["gen-a-fixture", "gen-b-fixture"],
		],
		[
			"the capture loop yields its entries, joining a line continuation",
			[...fromCapture("head\nfor gen in gen-a-fixture gen-b-fixture \\\n           gen-c-fixture; do\n  echo\n")].sort(),
			["gen-a-fixture", "gen-b-fixture", "gen-c-fixture"],
		],
		[
			"a name in a comment is not a list entry",
			[...fromCapture("# gen-ghost-fixture is mentioned here\nfor gen in gen-a-fixture; do\ndone\n")],
			["gen-a-fixture"],
		],
		[
			"drift is named in the direction it runs",
			compare(new Set(["gen-a-fixture", "gen-b-fixture"]), new Set(["gen-a-fixture"])).missingFromCapture,
			["gen-b-fixture"],
		],
	];
	let failed = 0;
	for (const [what, got, want] of cases) {
		if (JSON.stringify(got) !== JSON.stringify(want)) {
			failed++;
			console.error(`self-test FAIL: ${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
		}
	}
	if (failed === 0) console.log(`self-test: ${cases.length} cases, all as intended`);
	else console.error(`self-test: ${failed} of ${cases.length} cases failed`);
	return failed === 0;
}

function main(argv) {
	if (!selfTest()) {
		console.error("capture-list:check: the self-test failed, so this check cannot be trusted");
		process.exit(1);
	}
	if (argv.includes("--self-test")) return;

	const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
	const check = fromCheck(String(pkg.scripts?.["fixtures:check"] ?? ""));
	const capture = fromCapture(readFileSync(path.join(ROOT, "scripts/fixtures-capture.sh"), "utf8"));
	const { missingFromCapture, missingFromCheck } = compare(check, capture);
	if (check.size === 0) {
		console.error("capture-list:check: `fixtures:check` names no generator, so this scan read nothing");
		process.exit(1);
	}
	if (missingFromCapture.length > 0 || missingFromCheck.length > 0) {
		if (missingFromCapture.length > 0) {
			console.error(`capture-list:check: fixtures:check runs these, fixtures-capture.sh does not:`);
			for (const one of missingFromCapture) console.error(`  ${one}`);
		}
		if (missingFromCheck.length > 0) {
			console.error(`capture-list:check: fixtures-capture.sh regenerates these, fixtures:check does not:`);
			for (const one of missingFromCheck) console.error(`  ${one}`);
		}
		process.exit(1);
	}
	console.log(`capture-list:check: ${check.size} generators, the same list in both places`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2));
}
