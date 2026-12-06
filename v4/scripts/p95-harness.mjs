#!/usr/bin/env node
// P7.5: §5's performance sanity, as one-shot merge evidence (D556). Not a gate, not in CI.
//
// It boots BOTH apps on this machine against ONE seeded catalogue - v3 through `php -S`, v4 through
// the G1 boot seam (`tests/visual/v4-server.cjs`, real workerd through `wrangler dev`) - signs in on
// both with the same request sequence, and times a fixed number of requests per page per side after
// a warm-up. Then it reports p50/p95/min/max and compares v4's p95 with PHP's against §5's 1.5x.
//
//   PHP=/path/to/php node scripts/p95-harness.mjs [--items 200] [--warmup 20] [--requests 200]
//       [--json /tmp/p95.json] [--keep]
//
// Why one seeded dataset and not each app's own seed: a comparison of two apps reading two different
// catalogues compares the catalogues. `p95-fixture-state.php` wipes what it writes and inserts the
// same rows into whichever SQLite file it is given; v3's catalog.sqlite and v4's Durable Object
// database therefore hold the same 200 items, the same five-location tree and the same six
// categories, and the harness asserts both pages carry the same length and reach the same last item
// before it times anything.
//
// Why v4 is booted twice: its storage is written by workerd while it runs, so the dataset goes in
// between a boot that has run the app's own migrations and a boot that serves the measurement.
//
// Why this file is not wired into a workflow: PHP leaves the branch at cutover, so the comparison
// exists once; a wall-clock ratio asserted on shared runners is noise. CI keeps the percentile
// function's self-test (`test/perf/percentile.spec.ts`) instead. `v4/docs/performance.md` holds the
// numbers from a run of this harness.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { startV4 } from "../../tests/visual/v4-server.cjs";
import { summary } from "../test/perf/percentile.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const V4_ROOT = path.resolve(HERE, "..");
const ROOT = path.resolve(V4_ROOT, "..");

const CLOCK = "2026-06-15 09:00:00";
const ISO_CLOCK = "2026-06-15T09:00:00Z";
const PASSWORD = "p95-password";
const THRESHOLD = 1.5;

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	if (!arg.startsWith("--")) continue;
	const eq = arg.indexOf("=");
	if (eq > 0) args.set(arg.slice(2, eq), arg.slice(eq + 1));
	else args.set(arg.slice(2), process.argv[++i]);
}
const ITEMS = Number(args.get("items") ?? 200);
const WARMUP = Number(args.get("warmup") ?? 20);
const REQUESTS = Number(args.get("requests") ?? 200);
const JSON_OUT = args.get("json") ?? null;
const PHP = process.env.PHP ?? "php";

const die = (message) => {
	console.error(`p95-harness: ${message}`);
	process.exitCode = 1;
	throw new Error(message);
};

const freePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
		server.on("error", reject);
	});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `php` and return its stdout, failing loudly with stderr. */
const phpRun = (argv, options = {}) => {
	try {
		return execFileSync(PHP, argv, { cwd: ROOT, encoding: "utf8", ...options }).trim();
	} catch (error) {
		die(`php ${argv.join(" ")} failed: ${error.stderr || error.message}`);
	}
};

/** A cookie jar and the three requests both apps answer identically (consent, login, then pages). */
const session = (base) => {
	const jar = new Map();
	const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
	const store = (response) => {
		for (const raw of response.headers.getSetCookie?.() ?? []) {
			const [pair] = raw.split(";");
			const eq = pair.indexOf("=");
			jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
		}
	};
	const request = async (pathname, init = {}) => {
		const response = await fetch(base + pathname, {
			redirect: "manual",
			...init,
			headers: { cookie: cookieHeader(), ...(init.headers ?? {}) },
		});
		store(response);
		return response;
	};
	const get = (pathname) => request(pathname, { headers: { accept: "text/html" } });
	const post = (pathname, fields) =>
		request(pathname, {
			method: "POST",
			headers: {
				accept: "text/html",
				"content-type": "application/x-www-form-urlencoded",
				origin: base,
				referer: base + pathname,
			},
			body: new URLSearchParams(fields),
		});
	const signIn = async () => {
		const consent = await post("/consent", { consent: "accept", return: "/" });
		if (consent.status !== 303) die(`consent answered ${consent.status} at ${base}`);
		const page = await get("/login");
		if (page.status !== 200) die(`/login answered ${page.status} at ${base}`);
		const match = /<meta name="csrf" content="([^"]+)"/.exec(await page.text());
		if (!match) die(`/login carried no CSRF meta at ${base}`);
		const login = await post("/login", { csrf: match[1], username: "admin", password: PASSWORD });
		if (login.status !== 303) die(`sign-in answered ${login.status} at ${base}`);
	};
	return { get, post, signIn };
};

/** Warm up on a page, then time `REQUESTS` serial requests and return the samples in ms. */
const measure = async (app, page, marker) => {
	for (let i = 0; i < WARMUP; i++) {
		const response = await app.get(page);
		if (response.status !== 200) die(`warm-up of ${page} answered ${response.status}`);
		await response.text();
	}
	const samples = [];
	for (let i = 0; i < REQUESTS; i++) {
		const start = performance.now();
		const response = await app.get(page);
		const body = await response.text();
		samples.push(performance.now() - start);
		if (response.status !== 200) die(`${page} answered ${response.status} on request ${i + 1}`);
		if (!body.includes(marker)) die(`${page} did not carry ${JSON.stringify(marker)} on request ${i + 1}`);
	}
	return samples;
};

const environment = () => {
	const pkg = JSON.parse(readFileSync(path.join(V4_ROOT, "package.json"), "utf8"));
	return {
		machine: `${os.cpus()[0]?.model ?? "unknown"} x${os.cpus().length}`,
		platform: `${os.platform()} ${os.release()} ${os.arch()}`,
		memory_bytes: os.totalmem(),
		php: phpRun(["-r", "echo PHP_VERSION;"]),
		node: process.version,
		wrangler: pkg.devDependencies?.wrangler ?? "unknown",
		workerd: pkg.overrides?.workerd ?? "unknown",
		v3_driver: "sqlite - v3's own driver under `php -S`",
		v4_driver: "sqlite - the Durable Object storage behind DB_DRIVER=sqlite, through `wrangler dev`",
		clock: `${ISO_CLOCK} frozen on both sides`,
		load: os.loadavg(),
	};
};

const main = async () => {
	// The build the harness measures, so a table is never quoted without its commit.
	const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
	const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
	const base = mkdtempSync(path.join(os.tmpdir(), "apotheke-p95-"));
	const cleanup = [];
	const finish = () => {
		for (const stop of cleanup.reverse()) {
			try {
				stop();
			} catch {
				/* already gone */
			}
		}
		if (!args.has("keep")) rmSync(base, { recursive: true, force: true });
		else console.log(`p95-harness: kept ${base}`);
	};
	process.on("exit", finish);

	// ---- v3: migrate, seed, insert the dataset, boot php -S -----------------------------------
	const v3Data = path.join(base, "v3");
	const v3Env = {
		...process.env,
		DATA_DIR: path.join(v3Data, "data"),
		DB_DRIVER: "sqlite",
		APP_PASSWORD: PASSWORD,
		TZ: "UTC",
		APOTHEKE_CLOCK: CLOCK,
		CI_ENVIRONMENT: "production",
	};
	execFileSync(PHP, ["spark", "apotheke:migrate"], { cwd: ROOT, env: v3Env, stdio: "ignore" });
	execFileSync(PHP, ["spark", "apotheke:seed"], { cwd: ROOT, env: v3Env, stdio: "ignore" });
	const v3Db = path.join(v3Data, "data", "catalog.sqlite");
	const dataset = JSON.parse(
		execFileSync(PHP, [path.join(V4_ROOT, "scripts", "p95-fixture-state.php"), v3Db, String(ITEMS)], {
			cwd: ROOT,
			env: v3Env,
			encoding: "utf8",
		}),
	);
	const v3Port = await freePort();
	const v3 = spawn(PHP, ["-S", `127.0.0.1:${v3Port}`, "-t", "public", "public/router.php"], {
		cwd: ROOT,
		env: v3Env,
		stdio: ["ignore", "ignore", "pipe"],
	});
	let v3log = "";
	v3.stderr.on("data", (chunk) => {
		v3log = (v3log + chunk).slice(-4000);
	});
	cleanup.push(() => v3.kill("SIGKILL"));
	const v3Base = `http://127.0.0.1:${v3Port}`;
	for (let i = 0; ; i++) {
		try {
			if ((await fetch(`${v3Base}/login`)).status === 200) break;
		} catch {
			/* not listening yet */
		}
		if (i > 100) die(`php -S did not answer /login: ${v3log}`);
		await sleep(150);
	}

	// ---- v4: boot, stop, insert the same dataset into its storage, boot again ------------------
	const v4Data = path.join(base, "v4");
	const v4Env = { APP_PASSWORD: PASSWORD, TZ: "UTC", APOTHEKE_CLOCK: CLOCK };
	let v4 = await startV4({ dataDir: v4Data, env: v4Env });
	const v4Port = v4.port;
	v4.stop();
	cleanup.push(() => v4.stop());
	// Wait for workerd to release the file before writing to it.
	for (let i = 0; ; i++) {
		try {
			await fetch(`${v4.base}/healthz`);
		} catch {
			break;
		}
		if (i > 100) die("v4 did not stop");
		await sleep(100);
	}
	const doDir = path.join(v4Data, "v4", "v3", "do", "apotheke-v4-Installation");
	if (!existsSync(doDir)) die(`v4's Durable Object directory is missing: ${doDir}`);
	const dbs = readdirSync(doDir).filter((name) => /^[0-9a-f]{64}\.sqlite$/.test(name));
	if (dbs.length !== 1) die(`expected one v4 database in ${doDir}, found ${dbs.length}`);
	const v4Dataset = JSON.parse(
		execFileSync(PHP, [path.join(V4_ROOT, "scripts", "p95-fixture-state.php"), path.join(doDir, dbs[0]), String(ITEMS)], {
			cwd: ROOT,
			env: { ...process.env, TZ: "UTC" },
			encoding: "utf8",
		}),
	);
	if (JSON.stringify(v4Dataset) !== JSON.stringify(dataset)) die("the two sides did not receive the same dataset");
	v4 = await startV4({ dataDir: v4Data, env: v4Env, port: v4Port });

	// ---- sign in on both and check the catalogue before timing anything -----------------------
	const v3Session = session(v3Base);
	const v4Session = session(v4.base);
	await v3Session.signIn();
	await v4Session.signIn();
	const detailPath = `/item/${dataset.detail_item}`;
	const readPage = async (app, page) => {
		const response = await app.get(page);
		if (response.status !== 200) die(`${page} answered ${response.status}`);
		return response.text();
	};
	const v3List = await readPage(v3Session, "/");
	const v4List = await readPage(v4Session, "/");
	const v3Detail = await readPage(v3Session, detailPath);
	const v4Detail = await readPage(v4Session, detailPath);
	if (v3List.length !== v4List.length) die(`the list pages differ in length: ${v3List.length} vs ${v4List.length}`);
	if (v3Detail.length !== v4Detail.length) die(`the detail pages differ in length: ${v3Detail.length} vs ${v4Detail.length}`);
	// The list's default sort is "recent", so the newest item is on the first page and the oldest is
	// not; the marker the timed requests look for is a name that request actually renders.
	const newest = `Item ${String(dataset.items).padStart(3, "0")}`;
	for (const [side, body] of [
		["v3", v3List],
		["v4", v4List],
	]) {
		if (!body.includes(newest)) die(`${side}'s list does not carry ${newest}`);
	}

	// ---- measure ------------------------------------------------------------------------------
	const pages = [
		{ name: "GET /", path: "/", marker: newest },
		{
			name: `GET /item/${dataset.detail_item}`,
			path: detailPath,
			marker: `Item ${String(dataset.detail_item).padStart(3, "0")}`,
		},
	];
	const results = {};
	for (const page of pages) {
		results[page.name] = {
			php: await measure(v3Session, page.path, page.marker),
			v4: await measure(v4Session, page.path, page.marker),
		};
		for (const side of ["php", "v4"]) {
			results[page.name][side] = { ...summary(results[page.name][side]), samples: REQUESTS };
		}
	}

	const env = environment();
	const rows = pages.map((page) => {
		const php = results[page.name].php;
		const next = results[page.name].v4;
		return {
			page: page.name,
			php,
			v4: next,
			ratio: Math.round((next.p95 / php.p95) * 100) / 100,
			ok: next.p95 <= THRESHOLD * php.p95,
		};
	});

	console.log(`\napotheke ${branch} ${head} - both sides booted here, one seeded dataset`);
	console.log(
		`dataset: ${dataset.items} items, ${dataset.locations} locations, ${dataset.categories} categories, ${dataset.tags} tags ` +
			`(detail item ${dataset.detail_item}); ${WARMUP} warm-up, ${REQUESTS} timed requests per page per side, serial\n`,
	);
	console.log(
		"page".padEnd(16) +
			"side".padEnd(6) +
			"n".padStart(5) +
			"p50".padStart(10) +
			"p95".padStart(10) +
			"min".padStart(10) +
			"max".padStart(10),
	);
	for (const row of rows) {
		for (const side of ["php", "v4"]) {
			const s = row[side];
			console.log(
				String(side === "php" ? row.page : "").padEnd(16) +
					side.padEnd(6) +
					String(REQUESTS).padStart(5) +
					s.p50.toFixed(1).padStart(10) +
					s.p95.toFixed(1).padStart(10) +
					s.min.toFixed(1).padStart(10) +
					s.max.toFixed(1).padStart(10),
			);
		}
		console.log(`  ratio ${row.ratio}x (threshold ${THRESHOLD}x) ${row.ok ? "OK" : "OVER"}`);
	}
	console.log(`\nenvironment: ${JSON.stringify(env)}`);

	const report = {
		head,
		branch,
		dataset,
		warmup: WARMUP,
		requests: REQUESTS,
		threshold: THRESHOLD,
		rows,
		environment: env,
	};
	if (JSON_OUT) {
		const { writeFileSync } = await import("node:fs");
		writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`);
		console.log(`wrote ${JSON_OUT}`);
	}
	const over = rows.filter((row) => !row.ok);
	if (over.length > 0) {
		console.error(
			`\np95-harness: ${over.map((row) => `${row.page} at ${row.ratio}x`).join(", ")} over the ${THRESHOLD}x threshold - ` +
				"report the numbers, do not tune the dataset, the counts or the threshold (D556)",
		);
		process.exitCode = 1;
	}
};

await main();
