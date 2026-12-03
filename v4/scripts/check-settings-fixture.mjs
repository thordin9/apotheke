#!/usr/bin/env node
// The settings fixture's staleness check (plan §5 Phase 2 S2.1b, D290), and nothing else. Two facts,
// because this fixture has two kinds of answer:
//
//   1. every v3 file it was dumped from still hashes to what it recorded (`check-session-fixture.mjs`'s
//      check, repeated here so one command covers the fixture);
//   2. `src/settings/timezones.ts` still ships exactly the list v3's `DateTimeZone::listIdentifiers()`
//      answered — element for element, in order — because that file is *generated data* (D290) and a
//      hand edit to it is the one way the shipped answer could stop being v3's.
//
// It needs no PHP: the fixture is generated on a box with v3's toolchain, and the check that runs on
// every push only has to prove the oracle did not move under it.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const path = process.argv[2] ?? join(root, "v4/test/fixtures/php-settings-schema.json");
const fixture = JSON.parse(readFileSync(path, "utf8"));

const stale = [];
for (const [file, want] of Object.entries(fixture.sources)) {
	const got = createHash("sha256").update(readFileSync(join(root, file))).digest("hex");
	if (got !== want) stale.push(`${file}: ${want.slice(0, 12)}… → ${got.slice(0, 12)}…`);
}

if (stale.length > 0) {
	console.error("The settings fixture is stale; regenerate it with v4/scripts/gen-settings-fixture.sh:");
	for (const line of stale) console.error(`  ${line}`);
	process.exit(1);
}

// The shipped time-zone list: the string literals of `TIMEZONES`, in order.
const source = readFileSync(join(root, "v4/src/settings/timezones.ts"), "utf8");
const list = source.slice(source.indexOf("export const TIMEZONES"));
const shipped = [...list.matchAll(/"(\\.|[^"\\])*"/g)].map(([quoted]) => JSON.parse(quoted));
const want = fixture.timezones;
if (shipped.length !== want.length || shipped.some((name, i) => name !== want[i])) {
	const first = shipped.findIndex((name, i) => name !== want[i]);
	console.error(
		`v4/src/settings/timezones.ts is not v3's list: shipped ${shipped.length}, fixture ${want.length}` +
			(first === -1 ? "" : `, first difference at ${first}: ${shipped[first] ?? "—"} / ${want[first] ?? "—"}`),
	);
	process.exit(1);
}

console.log(
	`The settings fixture is current: ${Object.keys(fixture.sources).length} sources unchanged, ` +
		`${want.length} time zones match, ${Object.keys(fixture.definitions).length} keys.`,
);
