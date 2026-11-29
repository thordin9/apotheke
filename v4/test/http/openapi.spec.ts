// Citations (D168/D172): every `modules/`, `tests/Modules`, `app/Config` and `docs/api` path below is
// read at `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/openapi.json` (plan §5 Phase 2, D206): v3's `ApiController::openapi()` and the two
// methods of `tests/Modules/Core/OpenApiTest.php`, ported. One case per method, in v3's order:
//
//   :16 testTheDocumentIsValidOpenApi                     → "the document is a valid OpenAPI 3.0 document"
//   :23 testEveryRouteIsDocumentedAndEveryOperationRouted  → "every routed operation is documented and
//                                                             every documented operation is routed"
//
// The second is the strongest machine check the port can carry, and it is kept at full strength: v3
// asserts the two sets are **equal**, so it fails when a route is undocumented *and* when the document
// promises an operation nobody routed. Softening it to "every route is documented" would keep only the
// half that a route table can be talked into passing.
//
// v3's version of `:16` runs `cebe\openapi\Reader::validate()`, a full JSON-Schema validation of the
// document against OpenAPI 3.0. v4 has no such validator (no PHP, and no schema validator in the
// bundle), and a hand-rolled imitation would be a weaker claim wearing the same name — so what is
// asserted instead is named: the document parses, declares `3.0.x`, and every reference, path
// parameter, operation and schema in it resolves and is complete. That is the delta, said plainly:
// **structural invariants, not cebe's schema validation.**
//
// The bytes are a chain with two links, the same shape `test/html/assets.spec.ts` uses: the generator
// (`scripts/gen-openapi.mjs`, `npm run openapi:check` in CI) proves the embedded literal equals
// `docs/api/openapi.yaml`, and the case below hashes the **served** body against that file's own
// sha256 and byte count. Neither link can pass while the other is broken.

import { describe, expect, it } from "vitest";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { ROUTES } from "../../src/http/routes.generated";
import { OPENAPI_DOCUMENT, OPENAPI_SOURCE } from "../../src/openapi.generated";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: TEST_PAGE,
	login: TEST_LOGIN,
	signInEnabled: true,
};

/* ------------------------------------------------------------------------------------------------ *
 * The document, as a value. It is JSON in a `.yaml` file (its own header says it is "written in
 * YAML's JSON form"), which is why v3 serves it as is.
 * ---------------------------------------------------------------------------------------------- */

interface Parameter {
	readonly $ref?: string;
	readonly name?: string;
	readonly in?: string;
	readonly schema?: { readonly type?: string };
}

interface Operation {
	readonly operationId?: string;
	readonly parameters?: readonly Parameter[];
	readonly responses?: Readonly<Record<string, unknown>>;
}

interface Document {
	readonly openapi?: string;
	readonly info?: { readonly title?: string; readonly version?: string };
	readonly servers?: readonly { readonly url?: string }[];
	readonly paths?: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
	readonly components?: {
		readonly parameters?: Readonly<Record<string, Parameter>>;
		readonly responses?: Readonly<Record<string, unknown>>;
		readonly schemas?: Readonly<Record<string, unknown>>;
	};
}

const document = JSON.parse(OPENAPI_DOCUMENT) as Document;

/** The methods OpenAPI 3.0 lets a path item carry (`get`, `put`, `post`, …, plus `trace`). */
const VERSIONS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

/** `#/components/…/Name` → the object it names, or undefined when the pointer does not resolve. */
const resolveRef = (ref: string): unknown => {
	if (!ref.startsWith("#/")) {
		return undefined;
	}
	let node: unknown = document;
	for (const part of ref.slice(2).split("/")) {
		if (node === null || typeof node !== "object") {
			return undefined;
		}
		node = (node as Record<string, unknown>)[part];
	}
	return node;
};

/**
 * Every `$ref` in the document, and whether it resolves. A walk rather than a list of the three
 * component sections: a reference added anywhere (an operation's `requestBody`, a response's
 * `content`) is checked without this file being edited to know about it.
 */
const danglingRefs = (): string[] => {
	const missing: string[] = [];
	const walk = (node: unknown): void => {
		if (node === null || typeof node !== "object") {
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) {
				walk(item);
			}
			return;
		}
		for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
			if (key === "$ref" && typeof value === "string") {
				if (resolveRef(value) === undefined) {
					missing.push(value);
				}
				continue;
			}
			walk(value);
		}
	};
	walk(document);
	return missing;
};

/** An operation's parameters with `$ref`s resolved, as v3's `:23` does before reading a type. */
const parametersOf = (operation: Operation): Parameter[] =>
	(operation.parameters ?? []).map((parameter) =>
		parameter.$ref === undefined ? parameter : ((resolveRef(parameter.$ref) as Parameter | undefined) ?? {}),
	);

/** Every (path, method, operation) in the document, flattened. */
const operations = (): { path: string; method: string; operation: Operation }[] => {
	const rows: { path: string; method: string; operation: Operation }[] = [];
	for (const [path, item] of Object.entries(document.paths ?? {})) {
		for (const [method, operation] of Object.entries(item)) {
			rows.push({ path, method, operation });
		}
	}
	return rows;
};

/* ------------------------------------------------------------------------------------------------ *
 * `OpenApiTest:16`: the document is valid OpenAPI 3.0.
 * ---------------------------------------------------------------------------------------------- */

describe("the API document", () => {
	it("is a valid OpenAPI 3.0 document", () => {
		// v3: `assertStringStartsWith('3.0.', $spec->openapi)`.
		expect(document.openapi).toMatch(/^3\.0\.\d+$/);
		expect(document.info?.title).toBe("Apotheke API");
		expect(document.info?.version).toBe("1.0.0-p3");
		// `servers` is optional in the schema; when it is there, each entry has a url.
		for (const server of document.servers ?? []) {
			expect(typeof server.url).toBe("string");
		}

		// Every path is a path, and every key under it is a method — not a stray `parameters` or a
		// misspelt verb (which a reader would take as an operation that is documented).
		const paths = Object.entries(document.paths ?? {});
		expect(paths.length).toBeGreaterThan(0);
		for (const [path, item] of paths) {
			expect(path.startsWith("/"), path).toBe(true);
			for (const method of Object.keys(item)) {
				expect(VERSIONS.has(method), `${method} ${path}`).toBe(true);
			}
		}

		// Every operation is complete: an id (unique — it is what a generator or a client keys on), and
		// at least one response with a status. This is the part of "valid" that would otherwise be a
		// promise: an operation with no `responses` is a document that describes nothing.
		const ids = new Set<string>();
		for (const { path, method, operation } of operations()) {
			const label = `${method.toUpperCase()} ${path}`;
			expect(typeof operation.operationId, label).toBe("string");
			expect(operation.operationId?.length ?? 0, label).toBeGreaterThan(0);
			expect(ids.has(operation.operationId ?? ""), label).toBe(false);
			ids.add(operation.operationId ?? "");
			const statuses = Object.keys(operation.responses ?? {});
			expect(statuses.length, label).toBeGreaterThan(0);
			for (const status of statuses) {
				expect(/^([1-5][0-9][0-9]|default|2XX|3XX|4XX|5XX)$/.test(status), `${label} ${status}`).toBe(true);
			}
		}

		// Every reference resolves. A dangling `$ref` is the failure a validator would catch first and
		// the one a reader of the raw JSON cannot see.
		expect(danglingRefs()).toEqual([]);

		// Every `{placeholder}` in a path is a declared path parameter with a schema, which is also what
		// the parity case below needs in order to read a type.
		for (const { path, method, operation } of operations()) {
			for (const [, name] of path.matchAll(/\{([a-z_]+)\}/g)) {
				const declared = parametersOf(operation).find(
					(parameter) => parameter.name === name && parameter.in === "path",
				);
				expect(declared, `${method.toUpperCase()} ${path} {${name}}`).toBeDefined();
				expect(typeof declared?.schema?.type, `${method.toUpperCase()} ${path} {${name}}`).toBe("string");
			}
		}
	});

	/* ---------------------------------------------------------------------------------------------- *
	 * `OpenApiTest:23`: the documented operations and the routed operations are the same set.
	 * -------------------------------------------------------------------------------------------- */

	it("documents every routed operation and routes every documented operation", () => {
		// v3 walks `Services::routes()` for every verb but CLI and keeps `api/…` (minus the `api/(.*)`
		// catch-all) plus `consent` — the pages' no-JS consent form, documented though it is not under
		// /api. The generated table is the same route set, one row per (method, path).
		// The table's catch-alls are `api` and `api/(.*)`, and v3's filter drops both: the first because
		// `str_starts_with('api', 'api/')` is false, the second by name. The row flag says the same
		// thing, so the walk below skips them by flag and the equivalence is asserted here.
		const catchAllPaths = new Set(ROUTES.filter((route) => route.catchAll).map((route) => route.path));
		expect([...catchAllPaths].sort()).toEqual(["api", "api/(.*)"]);

		const routed: string[] = [];
		for (const route of ROUTES) {
			if (route.catchAll) {
				continue;
			}
			if (!(route.path.startsWith("api/") && route.path !== "api/(.*)") && route.path !== "consent") {
				continue;
			}
			routed.push(`${route.method.toLowerCase()} /${route.path}`);
		}

		// v3's expression of the same walk, in its own terms: a `{name}` becomes `([0-9]+)` — the shape a
		// route table spells an integer id — unless the parameter's schema says `string`, when it is
		// `([^/]+)`. Getting this wrong in either direction shows up as a mismatch on the very paths
		// with an id in them.
		const documented: string[] = [];
		for (const { path, method, operation } of operations()) {
			const types = new Map<string, string>();
			for (const parameter of parametersOf(operation)) {
				if (parameter.name !== undefined) {
					types.set(parameter.name, parameter.schema?.type ?? "integer");
				}
			}
			documented.push(
				`${method} ${path.replace(/\{([a-z_]+)\}/g, (_all, name: string) =>
					(types.get(name) ?? "integer") === "string" ? "([^/]+)" : "([0-9]+)",
				)}`,
			);
		}

		// Not vacuous: both sides are a real list, so an empty document and an empty table cannot pass.
		expect(routed.length).toBeGreaterThan(30);
		expect(documented.length).toBe(routed.length);
		expect(documented.sort()).toEqual(routed.sort());
	});
});

/* ------------------------------------------------------------------------------------------------ *
 * The answer itself: `ApiController::openapi()` is `200`, `application/json; charset=utf-8`, and the
 * file's bytes.
 * ---------------------------------------------------------------------------------------------- */

const hex = async (bytes: ArrayBuffer): Promise<string> =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

const get = () => routeRequest(new Request("http://localhost/api/v1/openapi.json"), CONFIG);

describe("GET /api/v1/openapi.json", () => {
	it("answers the document's own bytes, as JSON, without a session or a query", async () => {
		const routed = await get();
		expect(routed.response.status).toBe(200);
		expect(routed.response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		// The chain's `after:api` set, on a 200 as on a refusal: never cached, never sniffed, framed by
		// nobody (`src/http/problem.ts:apiHeaders`).
		expect(routed.response.headers.get("cache-control")).toBe("no-store");
		expect(routed.response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(routed.response.headers.get("content-security-policy")).toContain("sandbox");

		const body = await routed.response.arrayBuffer();
		// The two links: size, then hash, against the file the generator read.
		expect(body.byteLength).toBe(OPENAPI_SOURCE.bytes);
		expect(await hex(body)).toBe(OPENAPI_SOURCE.sha256);
		// And the served text *is* the embedded document, not a re-serialisation of it: `JSON.parse` +
		// `JSON.stringify` would be a different byte string (key order survives, whitespace does not).
		expect(new TextDecoder().decode(body)).toBe(OPENAPI_DOCUMENT);
	});
});
