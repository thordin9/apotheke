#!/usr/bin/env node
// G1's boot seam, exercised on every push (plan §6 Gate G1; D43's "a guard that never runs is not a
// guard", applied to a process rather than a list).
//
// tests/visual/fixtures.ts boots the app under test. Until G1 that was `php -S` (or the Docker
// image); G1 replaces it with v4 on workerd. The harness itself cannot be run in CI - no workflow
// runs Playwright on a push, and v4 still answers 501 for every page a slice has not ported - so the
// seam is proven here instead: this script imports the exact module the harness imports
// (tests/visual/v4-server.cjs), boots v4 through it, and asserts what the harness depends on.
//
// What it asserts, and why each one is here:
//   * the process it starts is wrangler and not php - the seam's whole point, asserted on the argv
//     the seam actually ran, with a negative case so the predicate cannot pass by never matching;
//   * `/healthz` 200 `.ok === true` with `.driver === "d1"` - workerd is up;
//   * `/readyz` 200 - the app's own migration and seed phase completed over HTTP, against a temp
//     `--persist-to` directory nobody else built, which is what makes a per-worker catalog possible;
//   * `/login` 200, HTML, a password field, and a `content-security-policy` header - the one page v4
//     serves in full, and the page whose v3 baseline the visual suite compares;
//   * `/settings/autofill` 501 with `application/problem+json` and code `route.not_implemented` - "501, never a
//     pretend 200", asserted rather than promised, and the page in that state printed by name. It was
//     `/` until S2.2b ported the list, and `/filters` until S2.2c ported the saved filters; the autofill settings
//     page is now the one no slice has ported, and the slice that ports it moves this probe again
//     (D412: one constant, moved in the same commit as the port);
//   * `/` 200, HTML, and the list's own header - a page behind the sign-in chain that a slice has
//     ported, so "the chain works" is asserted on a page rather than on the 501 fallback;
//   * `/filters` 200, HTML, and the saved-filters page's own markup - the same rule for the page that
//     was this probe before;
//   * `/account` 303 to `/login` - a ported page behind the chain, so the redirect a baseline depends
//     on is real;
//   * after `stop()`, the port refuses connections - `wrangler dev` runs workerd as a child, and a
//     leaked workerd holding the port is how the *next* worker's boot fails on a port the kernel
//     still owns while every probe says it is free.
//
//     node scripts/check-visual-boot.mjs              # boot and assert
//     node scripts/check-visual-boot.mjs --self-test  # only the argv and harness cases, no boot
//
// The self-test runs first on every invocation: a check that has never failed is a promise with a
// filename.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isoClock, startV4, v4Args, v4Vars } from "../../tests/visual/v4-server.cjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "../..");
const HARNESS = path.join(ROOT, "tests/visual/fixtures.ts");

/** True when no word of a command line is `php`; the seam may start wrangler, workerd and nothing else. */
const noPhp = (argv) => !argv.some((word) => path.basename(String(word)) === "php");

const SAMPLE = { port: 8791, persist: "/tmp/x", env: { APP_PASSWORD: "", TZ: "Europe/Athens" } };
/** The install password this check signs in with; the seed hashes it into the "admin" account. */
const PASSWORD = "visual-boot-check";
/** The harness's own consent cookie (playwright.config.ts `storageState`), so no banner is rendered. */
const CONSENT = "apotheke_consent=v1";

/**
 * The `reset: [` fixture block, from its marker to the matching `]`. Strings and line comments are
 * read as what they are, because both contain brackets: a comment carries `[` in prose and an
 * annotation's `'v4-booted'` is a quote. Returns "" when the marker or its bracket is missing.
 */
function resetBlock(text) {
	const at = text.indexOf("reset: [");
	if (at === -1) return "";
	let depth = 0;
	for (let i = text.indexOf("[", at); i < text.length; i++) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			for (i++; i < text.length; i++) {
				if (text[i] === "\\") { i++; continue; }
				if (text[i] === ch) break;
			}
			continue;
		}
		if (ch === "[") depth++;
		else if (ch === "]" && --depth === 0) return text.slice(at, i + 1);
	}
	return "";
}

const SELFTEST = [
	{
		name: "the seam's argv starts wrangler's dev server and names no php",
		ok: () => {
			const args = v4Args(SAMPLE);
			return args[0] === "dev" && noPhp(["/v4/node_modules/.bin/wrangler", ...args]);
		},
	},
	{
		name: "the no-php predicate is not vacuous: `php -S` is caught",
		ok: () => noPhp(["/usr/bin/php", "-S", "127.0.0.1:8787"]) === false,
	},
	{
		name: "every config var survives as --var KEY:VALUE, empty APP_PASSWORD included",
		ok: () => {
			const vars = v4Vars({ APP_PASSWORD: "" });
			const pairs = vars.filter((_, i) => i % 2 === 1);
			return (
				vars.filter((v) => v === "--var").length === 6 &&
				pairs.includes("DB_DRIVER:d1") &&
				pairs.includes("APP_PASSWORD:") &&
				pairs.includes("SEED_DEFAULTS:0")
			);
		},
	},
	{
		name: "the fixture's PHP-form clock becomes the ISO instant v4 reads",
		ok: () =>
			isoClock("2026-06-15 09:00:00") === "2026-06-15T09:00:00Z" &&
			isoClock("2026-06-15T09:00:00Z") === "2026-06-15T09:00:00Z" &&
			isoClock(undefined) === "2026-06-15T09:00:00Z",
	},
	{
		name: "the harness imports this seam, and v4 is the app an unset E2E_APP boots",
		ok: () => {
			if (!existsSync(HARNESS)) return false;
			const text = readFileSync(HARNESS, "utf8");
			// The flip pins the direction, not just the import: before it this line asserted the
			// opposite, and either direction is one word away from a green suite that measured
			// nothing. The Worker is the only supported runtime.
			return text.includes("from './v4-server.cjs'")
				&& text.includes("export const APP = 'v4';");
		},
	},
	{
		name: "the seam honours an explicit port, so a restart keeps the browser's origin",
		ok: () => v4Args({ port: 8791, persist: "/tmp/x", env: {} }).join(" ").includes("--port 8791"),
	},
	{
		name: "the seam lets the inspector port be chosen, so concurrent boots do not collide",
		ok: () => {
			// Measured at the seam, not assumed: four boots started together survived 1/3 and 2/4 without
			// this word and 4/4 with it, and four staggered by 6 s always survived. The loser's message
			// (`Address already in use (socket "direct:1:default")`) names the inspector proxy, not the app.
			const args = v4Args(SAMPLE);
			const at = args.indexOf("--inspector-port");
			return at !== -1 && args[at + 1] === "0";
		},
	},
	{
		name: "the harness reseeds v4 through the seam (reset calls restartV4 without a php seed)",
		ok: () => {
			if (!existsSync(HARNESS)) return false;
			// The block ends at its own closing bracket, not at a fixed offset: a window is a claim about
			// someone else's line count, and the 400-character one failed a correct harness the moment the
			// census annotation and a try/catch were added above the php seed (run 45694333366).
			const body = resetBlock(readFileSync(HARNESS, "utf8"));
			const restart = body.indexOf("server.restartV4");
			const phpSeed = body.indexOf("fixture(server, 'seed'");
			return body !== "" && restart !== -1 && phpSeed === -1;
		},
	},
	{
		name: "the reset block is found by its bracket, with comments and strings read as what they are",
		ok: () => {
			const text = "x src = { reset: [ // it's a comment with an unbalanced [ bracket\n"
				+ "  a(']'), b(`[`), c(1) ]], after: 2 }; y";
			return resetBlock(text) === "reset: [ // it's a comment with an unbalanced [ bracket\n  a(']'), b(`[`), c(1) ]";
		},
	},
	{
		name: "a reset block with no closing bracket is not a block, so the case above cannot pass on a fragment",
		ok: () => resetBlock("reset: [ no closing bracket here") === "",
	},
];

const selfTest = () => {
	let failed = 0;
	for (const c of SELFTEST) {
		let ok = false;
		try {
			ok = c.ok();
		} catch {
			ok = false;
		}
		if (!ok) {
			failed++;
			console.error(`  FAIL ${c.name}`);
		}
	}
	if (failed === 0) console.log(`self-test: ${SELFTEST.length} cases, all as intended`);
	else console.error(`self-test: ${failed} of ${SELFTEST.length} cases failed`);
	return failed === 0;
};

/**
 * Fetch without following a redirect, with a cookie jar: the 303 and the Cookie headers are the
 * assertions. The consent cookie is the harness's own (playwright.config.ts `storageState`), so the
 * sign-in this check walks is the one the visual suite walks.
 */
const get = async (base, p, cookie = CONSENT) => {
	const response = await fetch(base + p, { redirect: "manual", headers: { cookie } });
	return {
		status: response.status,
		type: response.headers.get("content-type") ?? "",
		location: response.headers.get("location") ?? "",
		cookies: response.headers.getSetCookie?.() ?? [],
		text: await response.text(),
		csp: response.headers.get("content-security-policy") ?? "",
	};
};

/** `a=1; b=2`, later values winning: a tiny jar, because the app rotates the session id on sign-in. */
const jar = (cookies) => {
	const pairs = new Map();
	for (const cookie of cookies) {
		const [pair] = cookie.split(";");
		const at = pair.indexOf("=");
		pairs.set(pair.slice(0, at), pair.slice(at + 1));
	}
	return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
};

async function main(argv) {
	if (!selfTest()) {
		console.error("visual-boot:check: the self-test failed, so this check cannot be trusted");
		process.exit(1);
	}
	if (argv.includes("--self-test")) return;

	const dataDir = mkdtempSync(path.join(os.tmpdir(), "apotheke-visual-boot-"));
	const errors = [];
	let server;
	const started = Date.now();
	try {
		server = await startV4({ dataDir, env: { DB_DRIVER: "d1", APP_PASSWORD: PASSWORD, TZ: "Europe/Athens" } });
		const ready = Date.now() - started;

		const health = await get(server.base, "/healthz");
		const healthJson = health.status === 200 ? JSON.parse(health.text) : {};
		if (healthJson.ok !== true) errors.push(`/healthz answered ${health.status} ${health.text}`);
		if (healthJson.driver !== "d1") errors.push(`/healthz reports driver ${healthJson.driver}, not d1`);

		const readyz = await get(server.base, "/readyz");
		if (readyz.status !== 200) errors.push(`/readyz answered ${readyz.status} after startV4 resolved: ${readyz.text}`);

		// The page the visual suite's login baselines compare, and the session it needs to continue.
		const login = await get(server.base, "/login");
		if (login.status !== 200) errors.push(`/login answered ${login.status}, not 200`);
		if (!login.type.startsWith("text/html")) errors.push(`/login is ${login.type || "untyped"}, not HTML`);
		if (!login.text.includes('name="password"')) errors.push("/login has no password field");
		if (login.csp === "") errors.push("/login carries no content-security-policy header");
		const csrf = /name="csrf" value="([0-9a-f]*)"/.exec(login.text)?.[1] ?? "";
		if (!/^[0-9a-f]{64}$/.test(csrf)) errors.push("invalid login csrf");
		if (login.cookies.length === 0) errors.push("/login set no session cookie, so no sign-in could follow");

		// Signing in: the route, the csrf filter and the session rotation, over HTTP.
		const form = new URLSearchParams({ username: "admin", password: PASSWORD, csrf });
		const post = await fetch(`${server.base}/login`, {
			method: "POST",
			body: form,
			redirect: "manual",
			headers: { cookie: jar([CONSENT, ...login.cookies]) },
		});
		if (post.status !== 303 || post.headers.get("location") !== "/") {
			errors.push(`POST /login answered ${post.status} ${post.headers.get("location") ?? "-"}, not 303 to /`);
		}
		const signedIn = jar([CONSENT, ...login.cookies, ...(post.headers.getSetCookie?.() ?? [])]);

		// "501, never a pretend 200": a page no slice has ported, reached as a signed-in admin, and the
		// answer names the controller that is missing. `/settings/autofill` is the autofill settings page, and it is this
		// probe until that slice lands; `/filters` held it until S2.2c.
		const labels = await get(server.base, "/labels", signedIn);
		if (labels.status !== 200 || !labels.type.startsWith("text/html") || !labels.text.includes('id="labels-css"')) errors.push("The signed-in labels page did not render");
		const unported = await get(server.base, "/settings/autofill", signedIn);
		if (unported.status !== 501) errors.push(`/settings/autofill answered ${unported.status} as a signed-in admin, not the honest 501`);
		if (!unported.type.startsWith("application/problem+json")) errors.push(`/settings/autofill is ${unported.type || "untyped"}, not problem+json`);
		if (!unported.text.includes("route.not_implemented")) errors.push("/settings/autofill 501 does not carry the code route.not_implemented");
		const missing = /Controllers\\\\([A-Za-z]+Controller)/.exec(unported.text)?.[1] ?? "";
		if (missing === "") errors.push(`/settings/autofill 501 does not name the controller that is missing: ${unported.text.slice(0, 120)}`);

		// A PORTED page behind the chain, rendered in full: the list (S2.2b). If this stops answering
		// 200 with its own markup, the chain or the page broke, and the 501 above would still pass.
		const home = await get(server.base, "/", signedIn);
		if (home.status !== 200) errors.push(`/ answered ${home.status} as a signed-in admin, not 200`);
		if (!home.type.startsWith("text/html")) errors.push(`/ is ${home.type || "untyped"}, not HTML`);
		if (!home.text.includes('<header class="top">')) errors.push("/ does not carry the list page's own header");
		if (home.text.includes("route.not_implemented")) errors.push("/ still carries a 501 body");

		// The page that used to be the 501 probe, now ported (S2.2c): the probe above can only move if
		// the page it left answers for itself.
		const filtersPage = await get(server.base, "/filters", signedIn);
		if (filtersPage.status !== 200) errors.push(`/filters answered ${filtersPage.status} as a signed-in admin, not 200`);
		if (!filtersPage.type.startsWith("text/html")) errors.push(`/filters is ${filtersPage.type || "untyped"}, not HTML`);
		if (!filtersPage.text.includes('id="sflist"') && !filtersPage.text.includes('class="empty"')) {
			errors.push("/filters does not carry the saved-filters page's own markup");
		}
		if (filtersPage.text.includes("route.not_implemented")) errors.push("/filters still carries a 501 body");

		// The two Manage pages (S2.2d), one per kind: both are the same handler with the kind read from
		// the route, so a break in either name shows up here.
		const locationsPage = await get(server.base, "/locations", signedIn);
		if (locationsPage.status !== 200) errors.push(`/locations answered ${locationsPage.status} as a signed-in admin, not 200`);
		if (!locationsPage.type.startsWith("text/html")) errors.push(`/locations is ${locationsPage.type || "untyped"}, not HTML`);
		if (!locationsPage.text.includes('class="addloc"')) errors.push("/locations does not carry the Manage page's own add form");
		if (locationsPage.text.includes("route.not_implemented")) errors.push("/locations still carries a 501 body");
		const categoriesPage = await get(server.base, "/categories", signedIn);
		if (categoriesPage.status !== 200) errors.push(`/categories answered ${categoriesPage.status} as a signed-in admin, not 200`);
		if (!categoriesPage.text.includes("categories")) errors.push("/categories does not carry its own page");

		// A ported page behind the chain: if this stops answering 200, the session or the chain broke.
		const account = await get(server.base, "/account", signedIn);
		if (account.status !== 200) errors.push(`/account answered ${account.status} as a signed-in admin, not 200`);

		const create = await get(server.base, "/new", signedIn);
		const token = /name="csrf" value="([0-9a-f]+)"/.exec(create.text)?.[1];
		if (!token) throw new Error("missing new item csrf");
		const saved = await fetch(`${server.base}/save`, {
			method: "POST", redirect: "manual", headers: { cookie: signedIn },
			body: new URLSearchParams({ csrf: token, name: "W1 inventory probe", quantity: "3" }),
		});
		if (saved.status !== 303 || saved.headers.get("location") !== "/?saved=1") {
			errors.push(`save: ${saved.status}, expected redirect to first saved item`);
		}
		const detail = await get(server.base, "/item/1", signedIn);
		if (detail.status !== 200 || !detail.text.includes("W1 inventory probe")) errors.push("item did not persist");
		const backup = await fetch(`${server.base}/backup.zip`, { redirect: "manual", headers: { cookie: signedIn } });
		const bytes = Buffer.from(await backup.arrayBuffer());
		if (backup.status !== 200 || backup.headers.get("content-type") !== "application/zip" ||
			bytes.length < 22 || bytes.readUInt32LE() !== 0x04034b50 || bytes.readUInt32LE(bytes.length - 22) !== 0x06054b50) {
			errors.push(`invalid backup archive (${backup.status})`);
		}

		// Same admin and local key, separate installation state: the first session must not cross.
		const other = await startV4({ dataDir: path.join(dataDir, "other"), env: { DB_DRIVER: "d1", APP_PASSWORD: PASSWORD } });
		try {
			const denied = await get(other.base, "/account", signedIn);
			if (denied.status !== 303 || denied.location !== "/login") {
				errors.push(`second installation /account: ${denied.status} ${denied.location}, expected 303 /login`);
			}
			const second = await get(other.base, "/login");
			const secondForm = new URLSearchParams(form);
			secondForm.set("csrf", /name="csrf" value="([0-9a-f]+)"/.exec(second.text)?.[1] ?? "");
			const auth = await fetch(`${other.base}/login`, {
				method: "POST", body: secondForm, redirect: "manual",
				headers: { cookie: jar([CONSENT, ...second.cookies]) },
			});
			const own = jar([CONSENT, ...second.cookies, ...auth.headers.getSetCookie()]);
			const isolated = await get(other.base, "/item/1", own);
			if (auth.status !== 303 || auth.headers.get("location") !== "/" || isolated.status !== 404 ||
				isolated.text.includes("W1 inventory probe")) errors.push("second installation inventory not isolated");
		} finally {
			other.stop();
		}

		if (!noPhp([server.command, ...server.args])) errors.push(`the seam ran a php process: ${server.command}`);

		for (const e of errors) console.error(`visual-boot:check: ${e}`);
		if (errors.length > 0) {
			console.error(`visual-boot:check: ${errors.length} finding(s) - the harness's v4 boot seam is not what it says it is`);
			console.error("--- wrangler log tail ---");
			console.error(server.tail());
			process.exitCode = 1;
			return;
		}
		console.log(
			`visual-boot:check: v4 ready in ${ready} ms; /healthz 200 (driver d1); /readyz 200; /login 200 (${login.text.length} bytes, csrf, CSP); POST /login 303 to /; /account 200; / 200 (${home.text.length} bytes, the list page); /labels 200; /settings/autofill 501 route.not_implemented (${missing}); item saved; ZIP downloaded; separate D1 session and inventory verified; no php process started.`,
		);
		console.log(`visual-boot:check: the page this probes as unported is named by the 501 itself: /settings/autofill -> ${missing}`);
	} finally {
		server?.stop();
		// A stop that leaves workerd on the port is the failure this waits for.
		if (server) {
			await new Promise((resolve) => setTimeout(resolve, 1500));
			try {
				await fetch(`${server.base}/healthz`);
				console.error("visual-boot:check: v4 answered after stop(); workerd outlived wrangler");
				process.exitCode = 1;
			} catch {
				/* refused: the process group went away together */
			}
		}
		rmSync(dataDir, { recursive: true, force: true });
	}
}

// Run only when invoked, so a test can import the pieces above without the exit.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
	await main(process.argv.slice(2));
}
