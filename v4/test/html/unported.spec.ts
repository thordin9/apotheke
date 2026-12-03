// Everything still unported still says so (plan §5 S1.1's corrected DoD).
//
// The slice renders `/login` and nothing else. Every other page route that does not need a session —
// permission `none` or `public` — must keep answering `501 route.not_implemented`. This is asserted
// as a list built from the generated table, so a route that quietly starts answering 200 fails here
// rather than being noticed by a reader; and because the list comes from the table, a route added to
// `Routes.php` arrives in it without anyone editing this file.

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isApi } from "../../src/http/problem";
import { ROUTES } from "../../src/http/routes.generated";

/** The page routes that reach a handler without a session: GET (HEAD answers as GET), no permission. */
const unported = ROUTES.filter(
	(route) =>
		route.method === "GET" &&
		!route.catchAll &&
		!isApi(route.path) &&
		route.name !== "login" &&
		// `/claim` answers since S1.2b: 404 without `APOTHEKE_HOSTED`, which is this Worker's setting.
		route.name !== "claim" &&
		// `/healthz` is answered before the router (D14, §11 rule 7), as it has been since S0.3.
		route.name !== "healthz" &&
		// The five public branding paths answer since D200 (`src/brand/web.ts`), which is why they are
		// named here rather than left to answer 501 like a page no slice has ported.
		//
		// `/backup/restore/check` answers since S6b.3 (D275): it is `none` on purpose (nginx asks it
		// before accepting a large upload) and answers 204/401/403 itself.
		!["theme.css", "labels.css", "manifest.webmanifest", "favicon.ico"].includes(route.name) &&
		!route.name.startsWith("brand/") &&
		route.name !== "backup/restore/check" &&
		(route.permission === "none" || route.permission === "public"),
);

/** A concrete path for a route pattern, as `router.spec.ts` does. */
const sample = (pattern: string): string =>
	`/${pattern
		.split("/")
		.map((segment) => (segment.startsWith("(") ? "x" : segment))
		.join("/")}`;

describe("the unported page routes", () => {
	it("are still a non-trivial list", () => {
		// Guards against the assertion below going vacuous if the filter above stops matching. The
		// bound is 2: D200 ported five of the nine rows this filter matched (the branding paths) and
		// S6b.3 the backup check, so what is left is `/health`, `/register` and `/upload/check`.
		expect(unported.length).toBeGreaterThan(2);
		expect(unported.map((route) => route.name)).toContain("register");
	});

	it("answer 501 route.not_implemented, not 200 and not an exception", async () => {
		for (const route of unported) {
			const response = await SELF.fetch(`http://localhost${sample(route.path)}`);
			const label = `${route.name} (${route.path})`;
			expect(response.status, label).toBe(501);
			const body = (await response.json()) as { code?: string; detail?: string };
			expect(body.code, label).toBe("route.not_implemented");
			expect(body.detail, label).toContain(route.handler);
		}
	});

	it("do not 501 for /login, which renders", async () => {
		const response = await SELF.fetch("http://localhost/login");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/html; charset=UTF-8");
	});
});
