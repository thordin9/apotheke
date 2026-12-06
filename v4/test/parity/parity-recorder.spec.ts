// The differential recorder's case (plan §5 P7.2, D540): v3's `tests/parity/recorder.php` and
// `tests/Unit/ParityRecorderTest.php` (6 methods) at `5d65939e^`, ported.
//
// The port is the recorder's own four pieces — the allowlist parser and its refusals, the HTML
// normalisation, the header filter and the recursive diff — plus the recorded sequence run against
// v4 and differenced against `php-parity.json`, the same steps answered by the PHP app.
//
// Four cases are v3's own unit tests, kept because they test the instrument rather than the app: an
// allowlist that drops a quirk must be refused (otherwise the allowlist can grow by accident), a diff
// must be empty only when the snapshots match (otherwise the recorder reports agreement it did not
// observe), the CSRF normalisation must actually normalise, and the allowlist must hold exactly the
// four approved quirks. A fifth pins the header filter, which is where a transport header could hide.
//
// The rest run the sequence, split by the part of v3's snapshot it covers, so a failure says which
// half moved:
//
//   * the install page — status, the kept headers, and the body bytes;
//   * the settings steps — the export before, the save's 303 and Location, the export after, the page;
//   * the probes — `/healthz` and `/health`, which are the one place v4's answer is deliberately its
//     own (see `DECLARED`);
//   * the core pair — the two probes and the three spellings of one original's URL.
//
// `DECLARED` is every difference that remains, with the reason and the evidence for it. It is not a
// widened allowlist: v3's four quirks stay v3's, untouched, and each entry here is a difference this
// build has on purpose or a defect reported to the plan — and an entry that stops being true fails
// the case, so the list can only shrink by being read.
//
// The sign-in is not a step: v3's client was already signed in when its step list began, and both
// sides here establish the same session the same way (POST /login with the page's CSRF token).

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import worker from "../../src/index";
import { type AppConfig, loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { openSession } from "../../src/session/request";
import { readPageData } from "../../src/settings";
import fixtureJson from "../fixtures/php-parity.json";
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import allowlistText from "./allowlist.yml?raw";
import {
	type Answer,
	type Ask,
	capture,
	coreCapture,
	csrfOf,
	diff,
	loadAllowlist,
	normalizeHtml,
	parityHeaders,
	REQUIRED_IDS,
	withoutTransport,
} from "./recorder";

const PASSWORD = "correct horse battery staple 2026";
/** The fixture's pinned instant, as `APOTHEKE_CLOCK` carries it — ISO, UTC. */
const CLOCK = "2026-06-15T09:00:00Z";
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
/** The two paths the entrypoint answers before the router. */
const PROBES = ["/healthz", "/health"];

const APP_CONFIG: AppConfig = loadConfig({ APP_PASSWORD: PASSWORD });

const fixture = fixtureJson as unknown as {
	readonly install: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly html: string;
	};
	readonly healthz: {
		readonly status: number;
		readonly body: string;
		readonly version: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly health_status: number;
		readonly health_json: unknown;
		readonly health_headers: Readonly<Record<string, string>>;
	};
	readonly settings: {
		readonly export_before: {
			readonly status: number;
			readonly headers: Readonly<Record<string, string>>;
			readonly json: unknown;
		};
		readonly save_status: number;
		readonly save_location: string;
		readonly export_after: {
			readonly status: number;
			readonly headers: Readonly<Record<string, string>>;
			readonly json: unknown;
		};
		readonly page_status: number;
		readonly page_html: string;
		readonly page_headers: Readonly<Record<string, string>>;
	};
	readonly core: {
		readonly healthz: {
			readonly status: number;
			readonly body: string;
			readonly headers: Readonly<Record<string, string>>;
		};
		readonly health: {
			readonly status: number;
			readonly body: string;
			readonly headers: Readonly<Record<string, string>>;
		};
		readonly originals: Readonly<
			Record<string, { readonly status: number; readonly body: string; readonly type: string }>
		>;
	};
};

/**
 * Every difference that remains between PHP's answers and v4's, with its reason. Three kinds, and the
 * kind is part of the entry so a reader can tell a decision from a defect at a glance:
 *
 *   * `decision` — v4 answers something else on purpose, and a document says why;
 *   * `transport` — the PHP development server's own headers, which no application can send;
 *   * `finding` — a difference that looks like a defect, reported to the plan with its evidence and
 *     pinned here so it cannot quietly become the expected answer. An entry whose diff disappears
 *     fails this case: that is how a repair gets noticed.
 */
interface Declared {
	readonly kind: "decision" | "transport" | "finding";
	readonly why: string;
}

const decision = (why: string): Declared => ({ kind: "decision", why });
const finding = (why: string): Declared => ({ kind: "finding", why });

/** v4's `/healthz` contract: the entrypoint's own answer (`src/index.ts:71-75`, `adapters.md:28`). */
const PROBE_DECISION =
	"v4's `/healthz` is a probe of its own: `src/index.ts:71-75` answers JSON `{ok, driver}` at the entrypoint, " +
	'before the router and the filter chain, and `v4/docs/adapters.md:28` says so ("/healthz always 200, never ' +
	'touches a database"). PHP answers text `ok` through the chain, with the security headers and ' +
	"`x-apotheke-version` that chain adds.";

/** The one route the recorder found unported, with the rows that say so. */
const HEALTH_FINDING =
	"FINDING (reported with P7.2, repair not in this slice): `/health` is still the 501 refusal. " +
	"`src/http/routes.generated.ts:27` carries `HealthController::health` with permission `none`, and " +
	'`src/http/router.ts` has no handler for it, so PHP\'s `{"status":"ok","version":"4.0.0-dev"}` has no ' +
	"v4 answer; v4 sends problem+json `route.not_implemented` naming the handler. This entry must be deleted, " +
	"and the case made to compare the body, when the route is ported.";

const DECLARED: Readonly<Record<string, Declared>> = {
	body: decision(PROBE_DECISION),
	"headers.content-security-policy": decision(PROBE_DECISION),
	"headers.content-type": decision(PROBE_DECISION),
	"headers.referrer-policy": decision(PROBE_DECISION),
	"headers.x-apotheke-version": decision(PROBE_DECISION),
	"headers.x-content-type-options": decision(PROBE_DECISION),
	"headers.x-frame-options": decision(PROBE_DECISION),
	version: decision(PROBE_DECISION),
	health_status: finding(HEALTH_FINDING),
	"health_headers.content-type": finding(HEALTH_FINDING),
	"health_json.code": finding(HEALTH_FINDING),
	"health_json.detail": finding(HEALTH_FINDING),
	"health_json.status": finding(HEALTH_FINDING),
	"health_json.title": finding(HEALTH_FINDING),
	"health_json.type": finding(HEALTH_FINDING),
	"health_json.version": finding(HEALTH_FINDING),
};

/** Where two answers part, as a window around the first byte that differs — a diff a human reads. */
const firstDifference = (php: string, v4: string): string => {
	let at = 0;
	while (at < php.length && at < v4.length && php[at] === v4[at]) {
		at += 1;
	}

	return `at ${at}: php ${JSON.stringify(php.slice(Math.max(0, at - 60), at + 60))} v4 ${JSON.stringify(v4.slice(Math.max(0, at - 60), at + 60))}`;
};

/** One session's cookie jar: what a browser keeps from a `Set-Cookie`. */
class Jar {
	private session: string | null = null;

	header(): string {
		return this.session === null ? CONSENTED : `${CONSENTED}; apothekesid=${this.session}`;
	}

	apply(lines: readonly string[]): void {
		for (const line of lines) {
			const [pair] = line.split(";");
			const at = (pair ?? "").indexOf("=");
			if (at === -1 || (pair ?? "").slice(0, at).trim() !== "apothekesid") {
				continue;
			}
			this.session = /max-age=0/i.test(line) ? null : (pair ?? "").slice(at + 1).trim();
		}
	}
}

/** The config a request is served with: the settings row, as `src/index.ts` builds it. */
const configFor = async (sql: Sql, path: string): Promise<RouterConfig> => {
	const data = await readPageData(sql, APP_CONFIG, path);

	return {
		publicUrl: "",
		https: false,
		hosted: false,
		maxUploadMb: APP_CONFIG.uploads.maxMb,
		page: data.page,
		login: { registrationOpen: data.registrationOpen, guestBrowsing: data.guestBrowsing },
		signInEnabled: data.signInEnabled,
		appClock: CLOCK,
		signInDeadlineMs: 0,
	};
};

/** The app's own answer, headers as they were sent. */
const asAnswer = async (response: Response): Promise<Answer> => {
	const body = await response.text();
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		headers[name.toLowerCase()] = value;
	});

	return { status: response.status, headers, body };
};

const send = async (
	sql: Sql,
	jar: Jar,
	method: string,
	path: string,
	form?: Readonly<Record<string, string>>,
): Promise<Answer> => {
	const body = form === undefined ? null : new URLSearchParams(form).toString();
	const request = new Request(`http://localhost${path}`, {
		method,
		headers: {
			cookie: jar.header(),
			...(form === undefined
				? {}
				: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost" }),
		},
		...(body === null ? {} : { body }),
	});
	// `/healthz` is answered by the entrypoint, before the chain — so the recorder asks the
	// entrypoint, as a probe does, rather than the router it never reaches.
	if (method === "GET" && PROBES.includes(path)) {
		return await asAnswer(await worker.fetch(request, env as never));
	}
	const session = await openSession({
		sql,
		request,
		now: Date.parse(CLOCK) / 1000,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, await configFor(sql, path), session);
	await session.flush();
	const answer = await asAnswer(routed.response);
	for (const line of [...routed.response.headers.getSetCookie(), ...session.cookieLines()]) {
		jar.apply([line]);
	}

	return answer;
};

/** A fresh installation, as `index.ts`'s boot leaves it: migrated, seeded, one admin. */
const install = async (name: string): Promise<Sql> => {
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(name)) as unknown as InstallationStub,
	);
	await runMigrations(sql, { now: CLOCK });
	const ready = await prepareInstallation(sql, APP_CONFIG, CLOCK);
	expect(ready.ok, JSON.stringify(ready)).toBe(true);

	return sql;
};

/** The session both sides record from: cookie consent, then the seeded admin's sign-in. */
const signIn = async (sql: Sql, jar: Jar): Promise<void> => {
	await send(sql, jar, "POST", "/consent", { consent: "accept", return: "/" });
	const login = await send(sql, jar, "GET", "/login");
	const token = /name="csrf" value="([a-f0-9]+)"/.exec(login.body)?.[1] ?? "";
	expect(token, "the sign-in page carries a CSRF token").not.toBe("");
	const signedIn = await send(sql, jar, "POST", "/login", {
		csrf: token,
		username: "admin",
		password: PASSWORD,
	});
	expect(signedIn.status).toBe(303);
	expect(signedIn.headers.location).toBe("/");
};

describe("the recorder's instrument, on its own", () => {
	it("holds exactly the four approved quirks, each with a behaviour and an expectation", () => {
		const entries = loadAllowlist(allowlistText);
		expect(entries.map((entry) => entry.id)).toEqual([...REQUIRED_IDS]);
		for (const entry of entries) {
			expect(entry.behaviour).not.toBe("");
			expect(entry.expect).toContain("identical to legacy");
		}
	});

	it("refuses an allowlist that drops a quirk, naming the one it lost", () => {
		// v3 removed I-3's block with a regex; the file is regenerated from its own text here, so the
		// case proves the parser refuses a list without I-3 rather than that a copy was edited.
		const dropped = allowlistText.replace(/^ {2}- id: I-3\n(?: {4}.*\n)*/m, "");
		expect(dropped).not.toContain("id: I-3");
		expect(() => loadAllowlist(dropped)).toThrow("I-3");
	});

	it("refuses a line it cannot read rather than skipping it", () => {
		expect(() => loadAllowlist(`${allowlistText}\nnonsense\n`)).toThrow("unreadable line");
	});

	it("normalises a CSRF token wherever a page prints one, and nothing else", () => {
		const one = `<meta name="csrf" content="${"a".repeat(64)}"><input type="hidden" name="csrf" value="${"b".repeat(64)}">`;
		const other = `<meta name="csrf" content="${"c".repeat(64)}"><input type="hidden" name="csrf" value="${"d".repeat(64)}">`;
		expect(normalizeHtml(one)).toBe(normalizeHtml(other));
		expect(normalizeHtml(one)).toContain('content="CSRF"');
		expect(normalizeHtml("<p>a</p>")).toBe("<p>a</p>");
	});

	it("reports a difference at the key path that differs, and nothing when the snapshots match", () => {
		const snap = { install: { status: 200 }, healthz: { body: "ok" } };
		expect(diff(snap, snap)).toEqual({});
		const changed = { install: { status: 200 }, healthz: { body: "no" } };
		expect(Object.keys(diff(snap, changed))).toEqual(["healthz.body"]);
		expect(diff(snap, changed)["healthz.body"]).toEqual({ left: "ok", right: "no" });
		// A long body is truncated, so a failure stays readable: v3's 180-character rule.
		const long = { body: "x".repeat(400) };
		expect(diff(long, { body: "y" }).body?.left).toBe(`${"x".repeat(180)}…`);
	});

	it("drops the four repeatable headers and the two the PHP server adds, and sorts the rest", () => {
		expect(
			parityHeaders({
				"x-frame-options": "SAMEORIGIN",
				date: "now",
				"content-type": "text/html",
				"set-cookie": "a=b",
				"content-length": "9",
			}),
		).toEqual({ "content-type": "text/html", "x-frame-options": "SAMEORIGIN" });
		expect(
			withoutTransport({ connection: "close", "x-powered-by": "PHP/8.4.4", "content-type": "text/html" }),
		).toEqual({
			"content-type": "text/html",
		});
	});
});

describe("the recorded sequence, PHP's answers against v4's", () => {
	let v4: Awaited<ReturnType<typeof capture>>;
	beforeAll(async () => {
		const sql = await install("parity-recorder");
		const jar = new Jar();
		await signIn(sql, jar);
		const ask: Ask = (method, path, form) => send(sql, jar, method, path, form);
		v4 = await capture(ask, async () => csrfOf((await send(sql, jar, "GET", "/")).body), {
			// v4's probe is its own contract (see DECLARED): 200 and "up", in JSON.
			up: (answer) => answer.status === 200 && JSON.parse(answer.body).ok === true,
		});
	});

	it("renders the install page v3 rendered, and the one indentation run it does not", () => {
		expect(v4.install.status).toBe(fixture.install.status);
		expect(withoutTransport(v4.install.headers)).toEqual(withoutTransport(fixture.install.headers));
		const php = fixture.install.html;
		const mine = v4.install.html;
		// FINDING (reported with P7.2, repair not in this slice): the empty list's filter block is
		// indented 40 spaces by v4 where PHP writes 30 — one run of spaces, at one offset, and nothing
		// else. The case pins the offset and the two runs, and proves that collapsing whitespace runs
		// makes the two pages identical: a second difference fails it.
		let at = 0;
		while (at < php.length && at < mine.length && php[at] === mine[at]) {
			at += 1;
		}
		expect(firstDifference(php, mine)).toContain(': php " (0)');
		expect(at).toBe(10558);
		expect(php.slice(at).startsWith('<label class="field"><span>Stock')).toBe(true);
		expect(mine.slice(at).match(/^ +/)?.[0].length).toBe(10);
		expect(mine.slice(at + 10)).toBe(php.slice(at));
		const collapse = (html: string): string => html.replace(/[ \t]+/g, " ");
		expect(collapse(mine)).toBe(collapse(php));
	});

	it("walks the settings steps v3 walked: export, save, export, page", () => {
		const php = {
			export_before: {
				status: fixture.settings.export_before.status,
				headers: withoutTransport(fixture.settings.export_before.headers),
				json: fixture.settings.export_before.json,
			},
			save_status: fixture.settings.save_status,
			save_location: fixture.settings.save_location,
			export_after: {
				status: fixture.settings.export_after.status,
				headers: withoutTransport(fixture.settings.export_after.headers),
				json: fixture.settings.export_after.json,
			},
			page_status: fixture.settings.page_status,
			page_html: fixture.settings.page_html,
			page_headers: withoutTransport(fixture.settings.page_headers),
		};
		const mine = {
			...v4.settings,
			export_before: {
				...v4.settings.export_before,
				headers: withoutTransport(v4.settings.export_before.headers),
			},
			export_after: {
				...v4.settings.export_after,
				headers: withoutTransport(v4.settings.export_after.headers),
			},
			page_headers: withoutTransport(v4.settings.page_headers),
		};
		expect(diff(php, mine)).toEqual({});
		// The two bodies are the expensive ones; named so a failure says which moved.
		expect(v4.settings.page_html).toBe(fixture.settings.page_html);
		expect(JSON.stringify(v4.settings.export_before.json)).toBe(
			JSON.stringify(fixture.settings.export_before.json),
		);
		expect(JSON.stringify(v4.settings.export_after.json)).toBe(
			JSON.stringify(fixture.settings.export_after.json),
		);
	});

	it("answers the probes as v4 documents, and everything else in the snapshot as v3 did", () => {
		const phpProbe = {
			healthz: {
				status: fixture.healthz.status,
				body: fixture.healthz.body,
				version: fixture.healthz.version,
				headers: withoutTransport(fixture.healthz.headers),
				health_status: fixture.healthz.health_status,
				health_json: fixture.healthz.health_json,
				health_headers: withoutTransport(fixture.healthz.health_headers),
			},
		};
		const v4Probe = {
			healthz: {
				status: v4.healthz.status,
				body: v4.healthz.body,
				version: v4.healthz.version,
				headers: withoutTransport(v4.healthz.headers),
				health_status: v4.healthz.health_status,
				health_json: v4.healthz.health_json,
				health_headers: withoutTransport(v4.healthz.health_headers),
			},
		};
		const measured = Object.keys(diff(phpProbe, v4Probe)).map((key) =>
			key.startsWith("healthz.") ? key.slice(8) : key,
		);
		// Every difference the probes have must be declared; nothing else may differ.
		expect(measured.sort()).toEqual(Object.keys(DECLARED).sort());
		// And v4's own probe contract, stated rather than implied.
		expect(v4Probe.healthz.status).toBe(200);
		expect(JSON.parse(v4Probe.healthz.body)).toMatchObject({ ok: true });
	});
});

describe("the core pair, PHP's answer against v4's", () => {
	it("answers the two probes and all three spellings of an original's URL the way v4 does", async () => {
		const sql = await install("parity-core");
		const jar = new Jar();
		await signIn(sql, jar);
		const core = await coreCapture((method, path, form) => send(sql, jar, method, path, form));
		// The three spellings of an original's URL agree exactly — status, body and type: v4 answers a
		// file path it has no file for the way the PHP server does, `Not found` in `text/plain`.
		expect(diff(fixture.core.originals, core.originals)).toEqual({});
		// The probes are the two answers the sequence case declares, so only their contract is
		// asserted here: the divergence is named once, in `DECLARED`, and stays named while it is true.
		expect(core.healthz.status).toBe(200);
		expect(JSON.parse(core.healthz.body)).toMatchObject({ ok: true });
	});
});
