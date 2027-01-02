#!/usr/bin/env node
// G1's flip gate (plan §5 G1): the harness's default app is v4, and this check is what says so.
//
// The flip is one line in tests/visual/fixtures.ts, so the interesting part is the evidence. Three
// things have to be true of a run on the default harness, and none of them is a count:
//
//   1. The default run must execute every test in EXECUTED and no others. A newly
//      enabled journey needs a named entry, and each screenshot needs a comparator control.
//   2. The comparator is reachable. "Zero diff on the pages v4 implements" is a threshold, not byte
//      equality (D66, D67): a file has changed when more than 5,000 pixels differ. A comparator that
//      cannot go red certifies nothing, so this plants pixels into a baseline and requires the run to
//      fail naming that baseline. It plants 6,000, not one: under a 5,000-pixel budget a one-pixel
//      plant is green by construction, and that is the rule's whole point - 663 px of measured noise
//      must not fail a correct build.
//   3. The unplanted run is green. That is the other side of the budget: whatever v4 renders today is
//      within 5,000 px of the committed baseline, which is what "zero diff on the pages v4 implements"
//      means at this threshold.
//
// The controls cover the desktop Chromium baselines in COMPARED. Other projects
// and journeys still require their own parity evidence.
//
// One rule is about the gate itself (D201). A red whose message carries no pixel count is not one
// failure: a dead boot, a navigation timeout, a screenshot size mismatch and a comparator that never
// compared all print one, and they have three different fixes. So the control keeps every
// invocation's whole stdout+stderr in tests/visual/flip-control/<baseline>-<planted|unplanted>.log,
// classifies the red against that text into a named cause, and prints the run's own block rather
// than a tail: at 9340f514 the three-line summary cost a real flake its cause, and a gate that
// mislabels a boot death as a comparator defect sends the next reader to the wrong file.
//
//     node check-visual-flip.mjs --report <playwright-json-report>  # the run's shape
//     node check-visual-flip.mjs --control                          # the comparator, planted and not
//     node check-visual-flip.mjs --self-test                        # only the cases
//
// The self-test runs first on every invocation: a gate that has never failed is a promise with a file.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { harvest } from "./visual-v4-map.mjs";
import { decodePng, encodePng, locateDiff } from "./lib/png.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const SHOTS = path.join(ROOT, "tests/visual/__screenshots__/desktop-chromium");
const BUDGET = 5_000;

/**
 * The tests a v4 default run executes, as `<spec file>|<test title>`. Named, not counted: this
 * list changes only when a page starts working (which un-skips a test) or stops (which adds a key),
 * and both are facts someone should read before a commit lands.
 */
const EXECUTED = [
	"visual-batch5.spec.ts|stocktake start and scan",
	"qa-v2.spec.ts|stocktake of an empty location offers to add items there",
	"stocktake.spec.ts|tick, scan a misplaced item, finish with moves @smoke",
	"stocktake.spec.ts|works without JavaScript",
	"control-panel.spec.ts|appearance: upload a PNG logo, then reset",
	"item.spec.ts|photos: add several, reorder, set cover, delete",
	"photos.spec.ts|drag to reorder; first photo becomes the cover",
	"photos.spec.ts|rotate + drag a crop on the canvas, save a new version @smoke",
	"photos.spec.ts|works without JavaScript: manual fields",
	"control-panel.spec.ts|appearance: SVG logo is cleaned",
	"originals.spec.ts|a photo under the limit is stored byte for byte and the served copy has no EXIF",
	"originals.spec.ts|a photo over the upload limit says the original is not kept",
	"item.spec.ts|edit: change fields, replace and remove the cover photo",
	"add.spec.ts|library input, inline new location + category, \"Save & new\" keeps them",
	"add.spec.ts|photo from the camera input, defaults, stepper, tags and custom fields @smoke",
	"expiry.spec.ts|set a date, badges, tiles, filters, history @smoke",
	"expiry.spec.ts|without JavaScript the filter links still work",
	"import.spec.ts|round-trips the CSV export",
	"import.spec.ts|upload, map, preview with errors, import @smoke",
	"item.spec.ts|one Edit button; Delete kept apart on phones",
	"item.spec.ts|detail page: photo gallery with arrows, counter and thumbnails @smoke",
	"locations-nested.spec.ts|build a tree, filter by a parent, trail on the item page, move and delete @smoke",
	"locations-nested.spec.ts|search finds items in sub-locations; overview rolls counts up",
	"merge.spec.ts|cancel leaves both items",
	"merge.spec.ts|pick a target, confirm, everything moves over @smoke",
	"qa-fixes.spec.ts|375px: tile labels and the search placeholder are not cut off",
	"qa-fixes.spec.ts|the camera button never covers the end of the page",
	"qa-v2.spec.ts|new item: ★ explained, two columns on desktop, Save bar never covers a field",
	"qa-v2.spec.ts|overview: collapsed on phones, open on wider screens",
	"roles.spec.ts|accounts off: everyone is an anonymous admin",
	"roles.spec.ts|guest browsing: off by default, then look-only guests",
	"roles.spec.ts|roles editor: custom role with granular permissions @smoke",
	"roles.spec.ts|self-registration with admin approval",
	"undo.spec.ts|bulk move, then undo; dismiss hides the bar",
	"undo.spec.ts|delete an item, then undo from the bar @smoke",
	"undo.spec.ts|edit, then undo",
	"users.spec.ts|first admin, add a viewer, the viewer can only look @smoke",
	"qa-fixes.spec.ts|/new has one field per name; the no-JS \"new location\" field is saved",
	"control-panel.spec.ts|system: bootstrap values are read-only",
	"labels.spec.ts|print labels for a selection; sizes from the Control Panel @smoke",
	"bulk.spec.ts|select mode: pick cards, move, tag, select all, delete with confirm",
	"control-panel.spec.ts|items: defaults pre-fill the add form",
	"search.spec.ts|shows the engine in System",
	"errors.spec.ts|404 for unknown pages and items",
	"data.spec.ts|QR labels: all locations, one location, per item, item label, print",
	"data.spec.ts|CSV export downloads the full catalog @smoke",
	"data.spec.ts|backup download, restore dry run, confirm @smoke",
	"data.spec.ts|restore rejects files that are not backups",
	"labels.spec.ts|a location with its sub-locations",
	"list.spec.ts|the labels page has an empty state",
	"control-panel.spec.ts|reached from the menu, every section opens @smoke",
	"control-panel.spec.ts|general: name and tagline",
	"control-panel.spec.ts|general: invalid values show an error and keep the input",
	"control-panel.spec.ts|appearance: accent preset, live preview, contrast warning",
	"control-panel.spec.ts|appearance: colour picker and typed value stay in sync",
	"control-panel.spec.ts|locale: currency, number and date formats",
	"control-panel.spec.ts|list: page size, sort and compact view",
	"control-panel.spec.ts|limits: expiry window and loan period",
	"control-panel.spec.ts|uploads: values are validated",
	"control-panel.spec.ts|security: turn sign-in on, sign in, turn it off",
	"control-panel.spec.ts|data: backup, CSV and settings export / import",
	"theme.spec.ts|Auto / Light / Dark is applied instantly and persists @smoke",
	"theme.spec.ts|works without JavaScript (form POST)",
	"value.spec.ts|overview totals, sort by value, editing a price @smoke",
	"search.spec.ts|ranked, highlighted, snippets and typo tolerance @smoke",
	"search.spec.ts|works without JavaScript",
	"list.spec.ts|filter sheet: location, category, tag, sort, chips and clear all",
	"list.spec.ts|instant search, including Greek without accents @smoke",
	"list.spec.ts|overview: tiles, range toggle, collapse persistence, tap to filter",
	"manage.spec.ts|delete a location and leave its items unassigned",
	"manage.spec.ts|add, rename, default, delete-with-move",
	"manage.spec.ts|add, rename, default, delete-with-move @smoke",
	"saved-filters.spec.ts|save, apply, rename and delete a filter combination @smoke",
	"duplicate.spec.ts|duplicate with photos opens the edit form of the copy",
	"errors.spec.ts|expired session (CSRF) shows a friendly page and changes nothing",
	"favourites.spec.ts|star on a card, favourites chip and filter @smoke",
	"favourites.spec.ts|recently viewed strip on the list",
	"favourites.spec.ts|star works without JavaScript",
	"history.spec.ts|item history and recent activity @smoke",
	"item.spec.ts|delete asks for confirmation @smoke",
	"list.spec.ts|shows the empty state with a call to action",
	"lending.spec.ts|lend, badges, filters, Lent page, return @smoke",
	"item.spec.ts|quantity +/- on the item page",
	"list.spec.ts|quantity +/- on a card",
	"stock.spec.ts|set a level, badge on card + detail, +/- toggles it, tile and filter",
	"barcode.spec.ts|manual lookup: unknown code → prefilled new item, then → the item @smoke",
	"barcode.spec.ts|barcode field on the edit form",
	"add.spec.ts|validation errors are shown inline",
	"auth.spec.ts|login, wrong password, logout @smoke",
	"attachments.spec.ts|wrong file type shows an error",
	"attachments.spec.ts|Markdown notes render safely @smoke",
	"branding.spec.ts|header logo, favicon links and manifest @smoke",
	"consent.spec.ts|no cookie before Accept, then the app as before @smoke",
	"list.spec.ts|grid of cards with photos, chips and quantities @smoke",
	"attachments.spec.ts|attach a PDF, download it, delete it",
	"visual-features.spec.ts|notes (Markdown) and attachments",
	"auth.spec.ts|login screen shows the logo",
	"visual-login.spec.ts|login page",
	"visual.spec.ts|error page",
];

/** Exercise each desktop screenshot in the default run with and without a pixel change. */
const COMPARED = [
	{ file: path.join(SHOTS, "visual-batch5.spec.ts/stocktake-start.png"), spec: "visual-batch5.spec.ts", grep: "stocktake start and scan$" },
	{ file: path.join(SHOTS, "visual-batch5.spec.ts/stocktake-scan.png"), spec: "visual-batch5.spec.ts", grep: "stocktake start and scan$" },
	{ file: path.join(SHOTS, "visual-features.spec.ts/item-notes-attachments.png"), spec: "visual-features.spec.ts", grep: "and attachments$" },
	{ file: path.join(SHOTS, "visual-login.spec.ts/login.png"), spec: "visual-login.spec.ts", grep: "login page" },
	{ file: path.join(SHOTS, "visual.spec.ts/not-found.png"), spec: "visual.spec.ts", grep: "error page" },
];

/** `auth.spec.ts|login screen shows the logo` for a row `harvest()` produced. */
export function pairOf(row) {
	const at = row.key.indexOf(": ");
	const file = at === -1 ? row.key : row.key.slice(0, at);
	const title = at === -1 ? "" : row.key.slice(at + 2).split(" › ").pop();
	return `${file}|${title}`;
}

/**
 * The run's shape as a verdict. Skipped is the map doing its job; served is a page v4 renders; dead
 * is a defect that no key may absorb (D77); unported or unexplained on a *default* run means the map
 * no longer names a test that still needs a page - either a new page regressed or a key was dropped.
 */
export function flipVerdict(rows) {
	const errors = [];
	const executed = [];
	let skipped = 0;
	let booted = 0;
	for (const row of rows) {
		if (row.status === "skipped") {
			skipped++;
			if (row.booted) booted++;
			continue;
		}
		executed.push(row);
		const pair = pairOf(row);
		if (row.kind === "dead") errors.push(`${pair} never had a live v4: ${row.why}`);
		else if (!EXECUTED.includes(pair)) errors.push(`${pair} executed on the default harness and is not one of the named tests (${row.kind}: ${row.why})`);
		else if (row.kind !== "served") errors.push(`${pair} ran but did not pass (${row.kind}: ${row.why})`);
	}
	for (const pair of EXECUTED) {
		if (!executed.some((row) => pairOf(row) === pair)) {
			errors.push(`${pair} did not run on the default harness, so the comparison it owns is no longer measured - if its page now answers 501 it needs a key instead`);
		}
	}
	return { errors, executed: executed.length, skipped, booted };
}

/** The diff count Playwright puts in a screenshot failure, in pixels; null when the message has none. */
export function diffCount(text) {
	const m = /([\d,]+) pixels \(ratio [\d.]+ of all image pixels\) are different/.exec(text);
	if (m === null) return null;
	return Number(m[1].replace(/,/g, ""));
}

/**
 * Why a control invocation came back red, read from its own text (D201). Each answer has a different
 * fix, which is why one sentence for all of them was the defect: `boot-death` is D77's class and no
 * budget change touches it; `test-error` is the page, the navigation or the browser, never the
 * comparison; `size-mismatch` is a baseline rendered at another size (a different browser build, or a
 * plant that rewrote the file wrong); `diff-within-budget` is a plant smaller than the budget, which
 * is green by construction; `diff-without-the-baseline-named` is a red about some other file; and
 * `diff-over-budget` is the verdict the control is asking for - the comparison ran and went red.
 *
 * The size check comes first on purpose: Playwright appends the pixel sentence to the size sentence
 * (`compareImages` in playwright-core: `sizesMismatchError + pixelsMismatchError`), so a mismatch over
 * the budget carries both and would otherwise be read as a clean diff. Under the budget it carries no
 * count at all - which is exactly the shape that went unexplained at 9340f514.
 */
export function classifyRed(output, name, budget = BUDGET) {
	if (/Expected an image \d+px by \d+px, received \d+px by \d+px/.test(output)) return "size-mismatch";
	if (/(wrangler dev exited|\/readyz answered \d{3}|v4 did not become ready|Address already in use|EADDRINUSE|is missing: run)/.test(output)) return "boot-death";
	const count = diffCount(output);
	if (count !== null) {
		if (count <= budget) return "diff-within-budget";
		return output.includes(name) ? "diff-over-budget" : "diff-without-the-baseline-named";
	}
	if (/(Test timeout of \d+ ?ms exceeded|Timeout \d+ ?ms exceeded|page\.goto:|net::ERR_|browserType\.launch|Executable doesn't exist|Could not decode expected image)/.test(output)) return "test-error";
	return "unclassified";
}

/** Overwrite the first `count` pixels of `img` row-major, each moved far enough to count as different. */
export function plantPixels(img, count) {
	if (count > img.width * img.height) throw new Error(`${count} pixels do not fit in ${img.width}x${img.height}`);
	const out = { width: img.width, height: img.height, rgba: Uint8Array.from(img.rgba) };
	for (let i = 0; i < count; i++) {
		const at = i * 4;
		// XOR rather than a fixed colour: a plant over a pixel that already has that colour would not
		// be a difference, and the control would fail for the wrong reason.
		out.rgba[at] ^= 0x40;
		out.rgba[at + 1] ^= 0x40;
		out.rgba[at + 2] ^= 0x40;
		out.rgba[at + 3] = 255;
	}
	return out;
}

/**
 * Where each control invocation's whole output, trace and screenshot land. Never Playwright's own
 * `tests/visual/results`: a run wipes its output directory at start, so four control invocations
 * after the suite would delete the suite's traces before anything uploaded them.
 */
const CONTROL_LOGS = path.join(ROOT, "tests/visual/flip-control");

/** Run one spec under the default harness; returns { ok, output, log }, `log` holding every byte. */
function run(spec, grep, state) {
	const dir = path.join(CONTROL_LOGS, state);
	const result = spawnSync(
		"npx",
		["playwright", "test", spec, "--project=desktop-chromium", "--grep", grep, "--retries=0", "--workers=1", "--reporter=line", `--output=${dir}`],
		{ cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
	mkdirSync(CONTROL_LOGS, { recursive: true });
	const log = path.join(CONTROL_LOGS, `${state}.log`);
	writeFileSync(log, output);
	return { ok: result.status === 0, output, log };
}

/**
 * Print a red's cause and the run's own words. The ─── rules and the empty lines are dropped; the
 * error block itself is not summarised, because the sentence that names the cause is usually not in
 * the last three lines (D201), and the file named here has every byte of it.
 */
function printRed(label, cause, result) {
	console.error(`control: ${label} -> red, cause: ${cause} (full output: ${result.log})`);
	const lines = result.output.split("\n").filter((l) => l.trim() !== "" && !/^[\s─=]+$/.test(l));
	for (const line of lines.slice(0, 40)) console.error(`control:   ${line.trimEnd()}`);
}

function selfTest() {
	const cases = [];
	const check = (name, fn) => {
		let ok = false;
		let why = "";
		try {
			const verdict = fn();
			ok = verdict === true || (verdict && verdict.ok === true);
			why = typeof verdict === "string" ? verdict : "";
		} catch (error) {
			why = String(error);
		}
		cases.push({ name, ok, why });
	};

	const row = (file, title, kind, status = "expected", booted = true) => ({
		key: `${file}: describe › ${title}`,
		status,
		kind,
		booted,
		why: kind,
	});
	const good = () => [
		...EXECUTED.map((pair) => {
			const [file, title] = pair.split("|");
			return row(file, title, "served");
		}),
		row("add.spec.ts", "add item", "skipped", "skipped"),
	];

	check("a run of the named tests and skips is the flip", () => flipVerdict(good()).errors.length === 0);
	check("an extra test executing is named, not counted", () => {
		const rows = [...good(), row("barcode.spec.ts", "barcodes", "served")];
		return flipVerdict(rows).errors.some((e) => e.includes("barcode.spec.ts|barcodes"));
	});
	for (const pair of ["attachments.spec.ts|attach a PDF, download it, delete it", "visual-features.spec.ts|notes (Markdown) and attachments"]) {
		check(`D590 requires ${pair}`, () => {
			const rows = good().filter((r) => pairOf(r) !== pair);
			return flipVerdict(rows).errors.some((e) => e.includes(pair) && e.includes("did not run"));
		});
	}
	check("a keyed test that passes is a finding: the map no longer matches the app", () => {
		const rows = [...good(), row("add.spec.ts", "add item", "unported", "expected")];
		return flipVerdict(rows).errors.some((e) => e.includes("add.spec.ts|add item") && e.includes("not one of the named tests"));
	});
	check("a boot death is a defect, never a skip", () => {
		const rows = [...good(), row("attachments.spec.ts", "notes", "dead", "unexpected", false)];
		return flipVerdict(rows).errors.some((e) => e.includes("never had a live v4"));
	});
	check("a named test that stops running fails: its baseline stopped being compared", () => {
		const rows = good().filter((r) => !r.key.startsWith("visual.spec.ts:"));
		return flipVerdict(rows).errors.some((e) => e.includes("visual.spec.ts|error page") && e.includes("did not run"));
	});
	check("a diff count is read in pixels, commas and all", () => diffCount("  6,042 pixels (ratio 0.01 of all image pixels) are different.") === 6042);
	check("a size mismatch is not a diff count", () => diffCount("Expected an image 1280px by 860px, received 1280px by 861px.") === null);
	check("a dead boot is a boot death, and names no pixel", () => {
		const text = "  1) [desktop-chromium] › tests/visual/visual.spec.ts:108:3 › visual › error page ──\n    Error: wrangler dev exited (1):\n ✘ [ERROR] Address already in use (socket \"direct:1:default\")\n  1 failed";
		return classifyRed(text, "not-found.png") === "boot-death";
	});
	check("a boot that never became ready is a boot death too", () => {
		const text = "    Error: v4 did not become ready at http://127.0.0.1:8787 within 60000 ms:\n<tail>\n  1 failed";
		return classifyRed(text, "login.png") === "boot-death";
	});
	check("a timeout or a navigation error is a test-level error", () => {
		const text = "    Test timeout of 45000ms exceeded.\n    Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:8787/not-found\n  1 failed";
		return classifyRed(text, "not-found.png") === "test-error";
	});
	check("a size mismatch over the budget is a size mismatch, not a clean diff", () => {
		// playwright-core's compareImages returns `sizesMismatchError + pixelsMismatchError`, so a
		// mismatch above the budget carries a pixel count as well - and that count is the trap.
		const text = "    Expected an image 1280px by 860px, received 1280px by 861px. 8,742 pixels (ratio 0.79 of all image pixels) are different.";
		return diffCount(text) === 8742 && classifyRed(text, "login.png") === "size-mismatch";
	});
	check("a diff inside the budget is named as one", () => {
		const text = "    1,344 pixels (ratio 0.12 of all image pixels) are different.";
		return classifyRed(text, "login.png") === "diff-within-budget";
	});
	check("a diff over the budget that does not name the baseline is named as one", () => {
		const text = "login-screen.png: 6,000 pixels (ratio 0.54 of all image pixels) are different.";
		return classifyRed(text, "login.png") === "diff-without-the-baseline-named";
	});
	check("a diff over the budget naming the baseline is the verdict the control wants", () => {
		const text = "    tests/visual/__screenshots__/desktop-chromium/visual.spec.ts/not-found.png: 6,000 pixels (ratio 0.54 of all image pixels) are different.";
		return classifyRed(text, "not-found.png") === "diff-over-budget";
	});
	check("a red nobody recognises says so instead of guessing", () => classifyRed("something new", "login.png") === "unclassified");
	check("planting N pixels is exactly N differing pixels", () => {
		const base = { width: 40, height: 20, rgba: new Uint8Array(40 * 20 * 4).fill(200) };
		const planted = plantPixels(base, 250);
		const diff = locateDiff(base, planted);
		return diff.count === 250 && diff.box.x === 0 && diff.box.y === 0 && diff.box.width === 40;
	});
	check("the comparator is the flip rule: 5,000 pixels, byte-exact", () => {
		const config = readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8");
		return /maxDiffPixels:\s*5_000/.test(config) && /threshold:\s*0[,\s]/.test(config) && !/maxDiffPixelRatio/.test(config);
	});
	check("the harness boots v4 when E2E_APP says nothing", () => {
		const harness = readFileSync(path.join(ROOT, "tests/visual/fixtures.ts"), "utf8");
		return harness.includes("export const APP = 'v4';") && !harness.includes("node:child_process");
	});
	check("snapshots are read-only by default", () => {
		return readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8").includes("updateSnapshots: 'none'");
	});

	let failed = 0;
	for (const c of cases) {
		if (!c.ok) {
			failed++;
			console.error(`  FAIL ${c.name}${c.why === "" ? "" : `: ${c.why}`}`);
		}
	}
	if (failed === 0) console.log(`self-test: ${cases.length} cases, all as intended`);
	else console.error(`self-test: ${failed} of ${cases.length} cases failed`);
	return failed === 0;
}

/** The flattened verdict, one line per fact, plus the exit code. */
function report(rows) {
	const { errors, executed, skipped, booted } = flipVerdict(rows);
	console.log(`flip: ${rows.length} test(s); ${executed} executed, ${skipped} skipped (${booted} with a v4 boot)`);
	for (const row of rows.filter((r) => r.status !== "skipped")) console.log(`  ran: ${pairOf(row)} (${row.kind})`);
	console.log(`flip: compared ${COMPARED.map((c) => path.basename(c.file)).join(", ")} on desktop-chromium`);
	for (const e of errors) console.error(`flip: ${e}`);
	if (errors.length > 0) {
		console.error(`flip: ${errors.length} finding(s) - the default harness is not the flip this gate signed`);
		process.exit(1);
	}
}

/**
 * The comparator, in the path a run uses: plant pixels into a committed baseline and require the
 * assertion to fail naming it; then restore the file byte for byte. The unplanted run first, because
 * it is the other side of the budget (and it tells us the base difference when the plant fails).
 */
function control() {
	const failures = [];
	for (const { file, spec, grep } of COMPARED) {
		const name = path.basename(file);
		if (!readFileSync(file)) throw new Error(`${file} is not readable`);
		const original = readFileSync(file);
		const unplanted = run(spec, grep, `${name}-unplanted`);
		if (!unplanted.ok) {
			const cause = classifyRed(unplanted.output, name);
			printRed(`${name} unplanted`, cause, unplanted);
			failures.push(`${name}: the unplanted run is red (${cause}), so the budget cannot be separated from the page - ${cause === "boot-death" ? "a boot death is D77's class, not a comparator one" : "the cause is above, not a pixel count"}`);
			continue;
		}
		console.log(`control: ${name} unplanted -> green`);
		try {
			const planted = plantPixels(decodePng(original), BUDGET + 1_000);
			writeFileSync(file, encodePng(planted));
			const red = run(spec, grep, `${name}-planted`);
			const count = diffCount(red.output);
			const cause = classifyRed(red.output, name);
			if (red.ok) {
				failures.push(`${name}: ${BUDGET + 1_000} planted pixels did not turn the assertion red, so this path does not compare this baseline`);
			} else if (cause !== "diff-over-budget") {
				printRed(`${name} planted`, cause, red);
				failures.push(
					cause === "diff-within-budget" ? `${name}: red with ${count} differing pixels, which is inside the ${BUDGET}-pixel budget`
					: cause === "diff-without-the-baseline-named" ? `${name}: red, ${count} pixels differ, but the message does not name the baseline`
					: `${name}: red for a reason that is not a pixel difference (${cause}) - the block above is the run's own words, not a tail`,
				);
			} else {
				console.log(`control: ${name} ${BUDGET + 1_000} planted -> red, ${count} pixels differ (base ${count - (BUDGET + 1_000)})`);
			}
		} finally {
			writeFileSync(file, original);
		}
	}
	for (const f of failures) console.error(`control: ${f}`);
	if (failures.length > 0) {
		console.error(`control: ${failures.length} finding(s) - the comparator is not reachable in the path the flip uses`);
		process.exit(1);
	}
	console.log("control: every compared baseline is read by the assertion, and the budget is above a plant of its own size");
}

async function main(argv) {
	if (!selfTest()) {
		console.error("flip-check: the self-test failed, so this gate cannot be trusted");
		process.exit(1);
	}
	if (argv.includes("--self-test")) return;
	const at = argv.indexOf("--report");
	if (at !== -1) {
		const file = argv[at + 1];
		if (file === undefined) {
			console.error("flip-check: usage: check-visual-flip.mjs --report <playwright-json-report> | --control | --self-test");
			process.exit(1);
		}
		report(harvest(JSON.parse(readFileSync(file, "utf8"))));
		return;
	}
	if (argv.includes("--control")) {
		control();
		return;
	}
	console.error("flip-check: usage: check-visual-flip.mjs --report <playwright-json-report> | --control | --self-test");
	process.exit(1);
}

if (process.argv[1] !== undefined && new URL(import.meta.url).pathname === process.argv[1]) {
	await main(process.argv.slice(2));
}
