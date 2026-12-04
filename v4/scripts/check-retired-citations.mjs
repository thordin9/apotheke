#!/usr/bin/env node
// A comment that cites a deleted path must name the commit that still holds it (D168, D170, D172).
//
// D36a+b deleted the PHP app's test tree, and later the app itself: at the head `modules/`, `tests/Modules`
// and `app/Config` name nothing in this repository. A comment that cites one is still useful — it is where
// a behaviour came from — but only if it says which commit still holds that file, because
// `git show 5d65939e^:modules/Auth/Accounts.php` resolves and `git show HEAD:modules/Auth/Accounts.php`
// does not. The convention was kept by hand and rotted where nobody was looking: at D172, 41 of the 46
// files that cite such a path named no commit, and D170 found three ledger notes in the same state. A
// convention kept by a sentence in a message is the failure D160 named, so this is a gate.
//
// What it asserts: every file under `v4/src` and `v4/test` that cites a retired path also names
// `5d65939e`, the commit that deleted the PHP app and its tests, and every line RANGE it cites is
// inside that file at that commit — `1 <= NN <= MM <= the file's line count` (D348). The second half
// exists because four ranges went wrong in one slice: `WantsJson :9-17` on a 15-line file,
// `AuthPages :71-86` five lines into `page()`, `save()`'s branches cited two lines early, and v4's
// own `resetSection` cited at the line it had in an older file. The path rule caught none of them,
// because it counts paths and cannot see a range. A range is checked only where it can be resolved:
// a fully-qualified `modules/...php:NN-MM`, or a backticked name that is exactly one PHP file's
// basename at that commit. `save()` names a method on several files, so it is skipped rather than
// guessed — what a range points INTO stays the reader's job. Two classes are excluded by rule, not by
// convenience:
//   * `v4/test/fixtures/**` — a generated provenance manifest (`scripts/gen-api-fixture.mjs:131` writes
//     `sources: { file: sha256(...) }` and `:152` verifies it), so a hand-added marker is erased at the
//     next capture, and a marker there would misstate what the file is;
//   * `*.generated.ts` — `scripts/gen-routes.mjs`'s output, for the same reason.
// `test/php-ledger.json` is inside the class: its notes cite those paths and D168 requires them to name
// the commit, which they do. A JSON file cannot carry a comment, so for a generated one the exclusion has
// to be by path; a hand-written one is held to the same rule as a .ts file.
//
// A FLOOR, because a check that resolves nothing passes every range (D355). The first run of the range
// half of this file saw six PHP files for the same reason (`ls-tree` without `--full-tree`) and could
// not have failed; so the scan now also counts what it resolved and fails below `RESOLVED_FLOOR`, which
// is 40 against the 64 this tree resolves. The number is a guard against the scan going blind, not a
// target: adding citations raises it, and the only way to drop under it is for the resolution to stop
// working.
//
//     node scripts/check-retired-citations.mjs              # the real tree
//     node scripts/check-retired-citations.mjs --self-test  # only the cases
//
// The self-test runs first on every invocation: a check that has never failed is a promise with a
// filename. Its cases assert the words this script prints, so a pattern that stops matching a form shows
// up as a failed case rather than a green run.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** The commit that deleted the PHP app and its tests; a citation of a retired path names it. */
export const RETIRE_COMMIT = "5d65939e";

/**
 * The fewest line ranges this tree may resolve (D355). 64 resolve at the commit this was written
 * against; the floor is well under that, because it exists to catch a scan that stopped seeing files,
 * not to pin a count that documentation changes would move.
 */
export const RESOLVED_FLOOR = 40;

/** Why a run is red for resolving too little, or `null` when it resolved enough. */
export function floorProblem(checked, floor = RESOLVED_FLOOR) {
	if (checked >= floor) {
		return null;
	}
	return `resolved only ${checked} line range(s), below the floor of ${floor}: the range check is not reading the tree, so a green run would mean nothing`;
}

/** Source extensions this reads. `.json` is here for the ledger, the one hand-written JSON in the tree. */
const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]);

/**
 * True when `text` cites a retired path. The lookbehind is the false-positive guard that matters:
 * `node_modules/` is not `modules/`, and a scanner that reports noise is one someone turns off.
 */
export function citesRetiredPath(text) {
	return /(?<![A-Za-z0-9_])modules\/|tests\/Modules|app\/Config/.test(text);
}

/** True when `text` names the commit a retired citation is read at. */
export function namesRetireCommit(text) {
	return text.includes(RETIRE_COMMIT);
}

/** True for the two generated classes D172 excludes by rule. */
export function isGenerated(rel) {
	return rel.startsWith("test/fixtures/") || rel.endsWith(".generated.ts");
}

/** Every scannable file under `src` and `test`, relative to `root`: `{ rel, text }`. */
export function corpus(root) {
	const out = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir).sort()) {
			const full = path.join(dir, name);
			const rel = path.relative(root, full).split(path.sep).join("/");
			if (isGenerated(rel)) continue;
			const st = statSync(full);
			if (st.isDirectory()) {
				walk(full);
				continue;
			}
			if (!EXTENSIONS.has(path.extname(name))) continue;
			out.push({ rel, text: readFileSync(full, "utf8") });
		}
	};
	walk(path.join(root, "src"));
	walk(path.join(root, "test"));
	return out;
}

/**
 * Every citation of a line range this repository makes in a comment, in the two forms it uses: a
 * fully-qualified `modules/...php:NN-MM`, and a backticked `Name` followed by a backticked
 * `:NN-MM`. Returns `{ path, first, last }` for the fully-qualified form and `{ name, first, last }`
 * for the other, so `resolveRanges()` can decide which can be checked.
 */
export function citationsOf(text) {
	const out = [];
	const qualified = /((?:modules|tests|app)\/[A-Za-z0-9_/.\-]+\.php):(\d+)(?:-(\d+))?/g;
	for (const m of text.matchAll(qualified)) {
		out.push({ path: m[1], first: Number(m[2]), last: Number(m[3] ?? m[2]) });
	}
	const named = /`([A-Za-z][A-Za-z0-9_.()]*)`\s*`:(\d+)(?:-(\d+))?`/g;
	for (const m of text.matchAll(named)) {
		out.push({ name: m[1].replace(/\(\)$/, ""), first: Number(m[2]), last: Number(m[3] ?? m[2]) });
	}
	return out;
}

/** True when the range is impossible on its face: `1 <= first <= last <= lines`. */
export function rangeProblem(first, last, lines) {
	if (!Number.isInteger(first) || !Number.isInteger(last)) {
		return "not a number";
	}
	if (first < 1) {
		return `line ${first} is before the file's first line`;
	}
	if (last < first) {
		return `ends at ${last}, before its own start ${first}`;
	}
	if (last > lines) {
		return `ends at ${last}, past the file's last line (${lines})`;
	}
	return null;
}

/**
 * The ranges that cannot be true, given a way to ask for a file's line count. `lineCount(path)`
 * returns the file's length at the cited commit, or `null` when the path is not there. `names` maps
 * a bare basename to the paths it names, so an ambiguous name is skipped rather than guessed.
 */
export function rangeFindings(files, lineCount, names) {
	const findings = [];
	/** How many ranges this could check at all — the number `floorProblem()` holds to a floor. */
	let checked = 0;
	for (const { rel, text } of files) {
		for (const cite of citationsOf(text)) {
			let target = cite.path ?? null;
			const label = cite.path ?? cite.name;
			if (target === null) {
				// A class name is CamelCase; a method name is not, and `run()`/`restore()` would resolve to
				// unrelated files called `run.php` and `restore.php`. Only a class is looked up.
				if (!/^[A-Z]/.test(cite.name)) {
					continue;
				}
				const candidates = names.get(`${cite.name}.php`) ?? [];
				if (candidates.length !== 1) {
					continue; // a method name, or a name several files share: not resolvable, so not checked
				}
				target = candidates[0];
			}
			const lines = lineCount(target);
			if (lines === null) {
				// A resolvable name for a file that is not there: checked, and a finding.
				checked += 1;
				findings.push(`  ${rel}: ${label}:${cite.first}-${cite.last} names no file at the cited commit`);
				continue;
			}
			checked += 1;
			const problem = rangeProblem(cite.first, cite.last, lines);
			if (problem !== null) {
				findings.push(`  ${rel}: ${label}:${cite.first}-${cite.last} ${problem}`);
			}
		}
	}
	return { findings, checked };
}

/** Files that cite a retired path, and the ones that cite one without naming the commit. */
export function verdict(files) {
	const citing = files.filter((f) => citesRetiredPath(f.text)).map((f) => f.rel);
	const offenders = files
		.filter((f) => citesRetiredPath(f.text) && !namesRetireCommit(f.text))
		.map((f) => f.rel);
	return { scanned: files.length, citing, offenders };
}

/** The line this check prints: green names the count and the commit, red names every file that fails. */
export function report({ scanned, citing, offenders }) {
	if (offenders.length === 0) {
		return `citations:check: ${citing.length} file(s) cite a retired path, all name ${RETIRE_COMMIT} (${scanned} scanned)`;
	}
	const lines = offenders.map((f) => `  ${f}`);
	return [
		`citations:check: ${offenders.length} of ${citing.length} file(s) that cite a retired path name no commit:`,
		...lines,
		`${RETIRE_COMMIT} is the commit that still holds the PHP app; cite it as \`...\` at \`${RETIRE_COMMIT}^\` beside the path`,
	].join("\n");
}

function selfTest() {
	const cases = [
		[
			"an unmarked citation is a finding, and it names the file",
			report(verdict([{ rel: "src/a.ts", text: "// ported from `modules/Auth/X.php`" }])).includes("  src/a.ts") &&
				report(verdict([{ rel: "src/a.ts", text: "// ported from `modules/Auth/X.php`" }])).includes(
					"1 of 1 file(s) that cite a retired path name no commit",
				),
			true,
		],
		[
			"a citation that names the commit passes, and the green line states the count",
			report(verdict([{ rel: "src/a.ts", text: "// `modules/Auth/X.php`, read at 5d65939e^" }])),
			`citations:check: 1 file(s) cite a retired path, all name 5d65939e (1 scanned)`,
		],
		[
			"`tests/Modules` alone is a citation",
			citesRetiredPath("// v3: `tests/Modules/Core/XTest.php`"),
			true,
		],
		["`app/Config` alone is a citation", citesRetiredPath("// the order `app/Config/Filters.php` runs"), true],
		[
			"`node_modules/` is not one — a scanner that reports noise is turned off",
			citesRetiredPath("// resolved from node_modules/@cloudflare/vitest-pool-workers"),
			false,
		],
		["a path with no slash after `modules` is not one", citesRetiredPath("// the modules table"), false],
		["the generated fixture manifest is excluded by rule", isGenerated("test/fixtures/php-api.json"), true],
		["a generated route table is excluded by rule", isGenerated("src/http/routes.generated.ts"), true],
		["a hand-written test file is not excluded", isGenerated("test/http/chain.spec.ts"), false],
		[
			"a `.md` file is outside the class: this reads source, not docs",
			EXTENSIONS.has(".md"),
			false,
		],
		[
			"a range that ends past the file is a finding, and it says by how much (D348)",
			rangeProblem(9, 17, 15),
			"ends at 17, past the file's last line (15)",
		],
		["a range inside the file is not", rangeProblem(1, 15, 15), null],
		["a range that ends before it starts is", rangeProblem(14, 9, 20), "ends at 9, before its own start 14"],
		[
			"both citation forms are read: the qualified path and the backticked class name",
			citationsOf("`WantsJson` `:9-17`, see `modules/Core/Http/WantsJson.php:10-14`").length,
			2,
		],
		[
			"a backticked method name is read too — the caller decides it is not a file",
			citationsOf("`save()` `:44-82`")[0]?.name,
			"save",
		],
		[
			"a scan that resolved nothing is red, not green (D355)",
			floorProblem(0) !== null,
			true,
		],
		[
			"the floor's own sentence names the count and the floor",
			floorProblem(3, 40),
			"resolved only 3 line range(s), below the floor of 40: the range check is not reading the tree, so a green run would mean nothing",
		],
		["enough ranges resolved is not a finding", floorProblem(40, 40), null],
	];
	let failed = 0;
	for (const [what, got, want] of cases) {
		if (got !== want) {
			failed++;
			console.error(`self-test FAIL: ${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
		}
	}
	if (failed === 0) console.log(`self-test: ${cases.length} cases, all as intended`);
	else console.error(`self-test: ${failed} of ${cases.length} cases failed`);
	return failed === 0;
}

/**
 * The line counts and names a range check needs, read from the commit the citations name. `git` is
 * only used here; the path rule above needs none. A repository without `5d65939e^` cannot answer, and
 * says so rather than passing — a range gate that silently skips is the class of gate this file is.
 */
function gitIndex() {
	const commit = `${RETIRE_COMMIT}^`;
	try {
		execFileSync("git", ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], { cwd: ROOT });
	} catch {
		console.error(
			`citations:check: ${commit} is not in this clone, so no line range can be checked; fetch history (\`git fetch --unshallow\`)`,
		);
		process.exit(1);
	}
	// `--full-tree`: `ls-tree` prints paths relative to the working directory without it, and this runs
	// from `v4/` — the first run of this check saw six PHP files and passed every range by finding none.
	const listing = execFileSync("git", ["ls-tree", "-r", "--name-only", "--full-tree", commit], { cwd: ROOT, encoding: "utf8" })
		.split("\n")
		.filter((one) => one.endsWith(".php"));
	const names = new Map();
	for (const path of listing) {
		const base = path.split("/").pop() ?? path;
		const list = names.get(base) ?? [];
		list.push(path);
		names.set(base, list);
	}
	const counts = new Map();
	const lineCount = (path) => {
		if (!counts.has(path)) {
			let lines = null;
			try {
				const text = execFileSync("git", ["show", `${commit}:${path}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
				lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
			} catch {
				lines = null;
			}
			counts.set(path, lines);
		}
		return counts.get(path) ?? null;
	};
	return { lineCount, names };
}

function main(argv) {
	if (!selfTest()) {
		console.error("citations:check: the self-test failed, so this check cannot be trusted");
		process.exit(1);
	}
	if (argv.includes("--self-test")) return;

	const files = corpus(ROOT);
	const result = verdict(files);
	console.log(report(result));
	const { lineCount, names } = gitIndex();
	const { findings, checked } = rangeFindings(files, lineCount, names);
	const tooFew = floorProblem(checked);
	if (tooFew !== null) {
		console.error(`citations:check: ${tooFew}`);
		process.exit(1);
	}
	if (findings.length > 0) {
		console.error(`citations:check: ${findings.length} citation(s) name a line range that cannot be true:`);
		for (const line of findings) {
			console.error(line);
		}
		process.exit(1);
	}
	if (result.citing.length === 0) {
		// A green zero would be a green nothing: the class is 46 files at D172, so none means the scan stopped.
		console.error("citations:check: no file cites a retired path at all, so this scan is not reading the tree");
		process.exit(1);
	}
	if (result.offenders.length !== 0) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2));
}
