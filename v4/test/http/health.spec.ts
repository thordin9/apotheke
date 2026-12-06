// Citations (D168/D172): the `modules/` paths below are read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `GET /health` (plan §5 Phase 7 P7.3, D545): `HealthController::health()` `:30-39` and its
// database-down branch, `:53-60`.
//
// The document is compared with v3's own, which `test/fixtures/php-parity.json` already carries —
// the parity recorder captured PHP's `/health` answer over HTTP, so this file does not need a second
// oracle: `health_json` is the body, and the header set is the page set `securityheaders` adds.
//
// The 500 is a route-level case rather than a captured one: v3 reaches it by making the connection
// service throw, which a capture box cannot do without stopping the database it is capturing from.
// The Sql here throws instead, and the assertion is v3's answer shape — an empty body with the two
// headers the controller had already set, and `Content-Type` removed by `EmptyBody`'s rule for a
// bodiless answer, which is `securityheaders` in v4.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { openSession } from "../../src/session/request";
import parityJson from "../fixtures/php-parity.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;

const parity = parityJson as unknown as {
	readonly healthz: {
		readonly health_status: number;
		readonly health_headers: Record<string, string>;
		readonly health_json: unknown;
	};
};

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p7-health-${n}`)) as unknown as InstallationStub,
	);
};

/** A `Sql` whose reads fail the way an unreachable database does. */
const broken = (): Sql => ({
	all: async () => {
		throw new Error("D1_ERROR: the installation object is unreachable");
	},
	batch: async () => {
		throw new Error("D1_ERROR: the installation object is unreachable");
	},
});

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

const ask = async (sql: Sql): Promise<Answer> => {
	const request = new Request("http://localhost/health", { headers: { cookie: CONSENTED } });
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, CONFIG, session);
	const kept: Record<string, string> = {};
	routed.response.headers.forEach((value, name) => {
		kept[name.toLowerCase()] = value;
	});
	return { status: routed.response.status, headers: kept, body: await routed.response.text() };
};

describe("/health", () => {
	let sql: Sql;

	beforeEach(() => {
		sql = fresh();
	});

	it("answers v3's document and its header set", async () => {
		const answer = await ask(sql);
		expect(answer.status).toBe(parity.healthz.health_status);
		expect(answer.status).toBe(200);
		expect(answer.body).toBe(JSON.stringify(parity.healthz.health_json));
		expect(answer.body).toBe(`{"status":"ok","version":"${APP_VERSION}"}`);
		// v3's own headers, minus the two the PHP development server adds: the page set (with
		// `Cache-Control: no-store`), and no `X-Apotheke-Version` — that one is `/healthz`'s.
		const {
			"x-powered-by": poweredBy,
			connection,
			...php
		} = parity.healthz.health_headers as Record<string, string>;
		expect({ "x-powered-by": poweredBy, connection }).toEqual({
			"x-powered-by": "PHP/8.4.4",
			connection: "close",
		});
		expect(answer.headers).toEqual(php);
		expect(answer.headers["x-apotheke-version"]).toBeUndefined();
	});

	it("answers the bodiless 500 when the database cannot be reached", async () => {
		const answer = await ask(broken());
		expect(answer.status).toBe(500);
		expect(answer.body).toBe("");
		// The two headers the controller set before probing survive; `Content-Type` does not, which is
		// `EmptyBody::untype()`'s rule for a bodiless error (`securityheaders` in v4).
		expect(answer.headers["cache-control"]).toBe("no-store");
		expect(answer.headers["content-type"]).toBeUndefined();
		// `SecurityHeaders::after()` still adds the page set to a non-problem answer.
		expect(answer.headers["x-frame-options"]).toBe("SAMEORIGIN");
		expect(answer.headers["content-security-policy"]).toContain("default-src 'self'");
	});
});
