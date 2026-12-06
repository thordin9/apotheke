// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `/register` (plan §5 Phase 7 P7.4, D548): `SignInController::register()` `:50-83` and
// `registerPage()` `:120-133`, through the real filter chain.
//
// Every answer is compared with `test/fixtures/php-register.json`, which `scripts/gen-register-fixture.sh`
// captured over HTTP from a migrated and seeded v3: the page byte for byte (including the whitespace
// PHP's `?>` leaves behind), each refusal's message and status, both redirects' `Location`, and the
// header maps — because a 422 page carries the session's `no-store, no-cache, must-revalidate` and a
// 419 a different line again, which are v3's own answers on the same box.
//
// The limiter counts per client address and every request here comes from the same one, so the case
// that measures the 429 clears `auth_attempts` first and then spends five attempts — the state the
// capture asked its own 429 from.
//
// The installation's first admin is the Worker environment's `APP_PASSWORD`: the installation object
// prepares itself on first use with `env`'s values, so this file reads the same config rather than
// inventing a second password the seed would not have hashed.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { encodeSetting } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { type AppConfig, loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { openSession } from "../../src/session/request";
import { readPageData } from "../../src/settings";
import fixtureJson from "../fixtures/php-register.json";

const APP_CONFIG: AppConfig = loadConfig(env as unknown as Record<string, string | undefined>);
const PASSWORD = APP_CONFIG.appPassword;
const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;

type Answer = {
	readonly status: number;
	readonly setCookie: boolean;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
};

const fixture = fixtureJson as unknown as { readonly answers: Readonly<Record<string, Answer>> };

let n = 0;
const install = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p7-register-${n}`)) as unknown as InstallationStub,
	);
	await prepareInstallation(sql, APP_CONFIG, "2026-06-15 09:00:00");
	return sql;
};

/** One visitor's cookie jar: consent, and the session id the page's token minted. */
class Jar {
	session: string | null = null;

	/** The closed page's capture was asked without the consent cookie, so this jar can be too. */
	constructor(private readonly consented = true) {}

	header(): string {
		const consent = this.consented ? CONSENTED : "";
		if (!this.consented) {
			return "";
		}
		return this.session === null ? consent : `${consent}; apothekesid=${this.session}`;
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

const configFor = async (sql: Sql): Promise<RouterConfig> => {
	const data = await readPageData(sql, APP_CONFIG, "/register");
	return {
		publicUrl: "",
		https: false,
		hosted: false,
		maxUploadMb: APP_CONFIG.uploads.maxMb,
		page: data.page,
		login: { registrationOpen: data.registrationOpen, guestBrowsing: data.guestBrowsing },
		signInEnabled: data.signInEnabled,
		signInDeadlineMs: 0,
	};
};

interface Sent {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
	readonly setCookie: boolean;
}

const send = async (
	sql: Sql,
	jar: Jar,
	init: {
		readonly path?: string;
		readonly method?: string;
		readonly form?: Readonly<Record<string, string>>;
	} = {},
): Promise<Sent> => {
	const body = init.form === undefined ? null : new URLSearchParams(init.form).toString();
	const request = new Request(`http://localhost${init.path ?? "/register"}`, {
		method: init.method ?? (body === null ? "GET" : "POST"),
		headers: {
			cookie: jar.header(),
			...(body === null
				? {}
				: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost" }),
		},
		...(body === null ? {} : { body }),
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, await configFor(sql), session);
	await session.flush();
	const lines = [...routed.response.headers.getSetCookie(), ...session.cookieLines()];
	for (const line of lines) {
		jar.apply([line]);
	}
	const headers: Record<string, string> = {};
	routed.response.headers.forEach((value, name) => {
		headers[name.toLowerCase()] = value;
	});
	return {
		status: routed.response.status,
		headers,
		body: await routed.response.text(),
		setCookie: lines.length > 0,
	};
};

/** The page's CSRF token, from the metatag a browser posts back. */
const csrfOf = (html: string): string => /name="csrf" content="([a-f0-9]+)"/.exec(html)?.[1] ?? "";

const setRow = async (sql: Sql, name: string, value: string): Promise<void> => {
	await sql.batch([{ sql: "UPDATE settings SET value = ? WHERE name = ?", params: [value, name] }]);
};

/** The fixture's answer, with v4's own token normalised to the fixture's `<csrf>`. */
const expectAnswer = (got: Sent, want: Answer, token = ""): void => {
	expect(got.status).toBe(want.status);
	const { "set-cookie": _cookie, ...headers } = got.headers;
	expect(headers).toEqual(want.headers);
	expect(got.setCookie).toBe(want.setCookie);
	expect(token === "" ? got.body : got.body.split(token).join("<csrf>")).toBe(want.body);
};

describe("/register", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = await install();
	});

	it("answers the closed page's 404 before anything else", async () => {
		// The seeded state — `auth_register_disabled` is v3's default `true` — asked without the
		// consent cookie, as the capture was: the page prints its notice and `data-no-cookies`.
		expectAnswer(await send(sql, new Jar(false)), fixture.answers.closed as Answer);
	});

	it("renders v3's page, and a HEAD of it has the same headers and no body", async () => {
		await setRow(sql, "auth_register_disabled", "false");
		const jar = new Jar();
		const open = await send(sql, jar);
		expectAnswer(open, fixture.answers.open as Answer, csrfOf(open.body));

		// The capture's HEAD reuses the same jar, so its session is already minted: HEAD answers from
		// GET (`headasget`) and, with nothing left to start, sets no cookie.
		const head = await send(sql, jar, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.body).toBe("");
		const { "set-cookie": _cookie, ...headers } = head.headers;
		expect(headers).toEqual((fixture.answers.head as Answer).headers);
	});

	it("prints the approval sentence when registrations need approval", async () => {
		await setRow(sql, "auth_register_disabled", "false");
		// The capture's page is asked from the same visitor as `open`, whose session already exists;
		// so is this one, which is why it sets no cookie either.
		const jar = new Jar();
		await send(sql, jar);
		await setRow(sql, "auth_register_approval", "true");
		const answer = await send(sql, jar);
		expectAnswer(answer, fixture.answers.openApproved as Answer, csrfOf(answer.body));
	});

	it("sends a signed-in visitor to `/`", async () => {
		await setRow(sql, "auth_register_disabled", "false");
		const jar = new Jar();
		const form = await send(sql, jar);
		const login = await send(sql, jar, {
			path: "/login",
			form: { csrf: csrfOf(form.body), username: "admin", password: PASSWORD },
		});
		expect(login.status).toBe(303);
		const answer = await send(sql, jar);
		expectAnswer(answer, fixture.answers.signedIn as Answer);
	});

	it("falls back to `viewer` for a role the table does not have, and prints the configured one", async () => {
		// Not a captured state: the fixture is v3's default, whose configured role IS `viewer`. The
		// two rules are v3's code (`Accounts::registerRole()` `:172-177` and `RoleRepository::name()`
		// `:151-154` at `5d65939e^`) and both halves are observable here: the page's hint prints the
		// configured key's display name with `ucfirst()`'s fallback, and the account gets `viewer`.
		await setRow(sql, "auth_register_disabled", "false");
		await setRow(sql, "auth_register_role", encodeSetting("ghost"));
		const jar = new Jar();
		const page = await send(sql, jar);
		expect(page.status).toBe(200);
		expect(page.body).toContain("New accounts get the role <b>Ghost</b>.");

		const long = "long-enough-password";
		const created = await send(sql, jar, {
			form: { csrf: csrfOf(page.body), username: "ghosted", new: long, confirm: long },
		});
		expect(created.status).toBe(303);
		expect(created.headers.location).toBe("/?done=welcome");
		const rows = await sql.all({ sql: "SELECT role, status FROM users WHERE username_key = 'ghosted'" });
		expect(rows).toEqual([{ role: "viewer", status: "active" }]);
	});

	it("answers v3's four 422s, both 303s, the 419 and the sixth attempt's 429", async () => {
		await setRow(sql, "auth_register_disabled", "false");
		await sql.batch([{ sql: "DELETE FROM auth_attempts" }]);
		const jar = new Jar();
		const form = await send(sql, jar);
		const token = csrfOf(form.body);
		const post = (fields: Record<string, string>) => send(sql, jar, { form: { csrf: token, ...fields } });
		const long = "long-enough-password";

		// Four refusals, each the page again with v3's message and the typed name.
		expectAnswer(
			await post({ username: "bad name!", new: long, confirm: long }),
			fixture.answers.badName as Answer,
			token,
		);
		expectAnswer(
			await post({ username: "newcomer", new: long, confirm: "different-password" }),
			fixture.answers.mismatch as Answer,
			token,
		);
		expectAnswer(
			await post({ username: "newcomer", new: "short", confirm: "short" }),
			fixture.answers.short as Answer,
			token,
		);
		expectAnswer(
			await post({ username: "admin", new: long, confirm: long }),
			fixture.answers.taken as Answer,
			token,
		);

		// The fifth attempt is allowed: the account is created and signed in.
		expectAnswer(
			await post({ username: "newcomer", new: long, confirm: long }),
			fixture.answers.active as Answer,
		);
		// ...and this visitor now carries a session, so the sixth attempt comes from a fresh one —
		// the counter is the address's, not the session's.
		const other = new Jar();
		const otherForm = await send(sql, other);
		expectAnswer(
			await send(sql, other, {
				form: { csrf: csrfOf(otherForm.body), username: "another", new: long, confirm: long },
			}),
			fixture.answers.throttled as Answer,
			csrfOf(otherForm.body),
		);

		// A pending registration: a fresh count, approval on.
		await sql.batch([{ sql: "DELETE FROM auth_attempts" }]);
		await setRow(sql, "auth_register_approval", "true");
		const waiting = new Jar();
		const waitingForm = await send(sql, waiting);
		expectAnswer(
			await send(sql, waiting, {
				form: { csrf: csrfOf(waitingForm.body), username: "waiting", new: long, confirm: long },
			}),
			fixture.answers.pending as Answer,
		);
		await setRow(sql, "auth_register_approval", "false");

		// A POST with no token is a 419 from the page chain, before the limiter.
		await sql.batch([{ sql: "DELETE FROM auth_attempts" }]);
		const noToken = new Jar();
		const tokenPage = await send(sql, noToken);
		// The 419 page renders the shell, which prints the session's token in its metatag — so the
		// fixture's `<csrf>` is that token, not the one the form would have carried.
		expectAnswer(
			await send(sql, noToken, { form: { username: "nobody", new: long, confirm: long } }),
			fixture.answers.csrf as Answer,
			csrfOf(tokenPage.body),
		);
	});
});
