// `docs/router.md` and `docs/self-host-docker.md`: their "still answers 501" claims, resolved
// against the router (plan D490; the second file is D524 — the docker walkthrough said `GET
// /backup.zip` "is not ported to v4 yet … gets `501`" while the smoke downloaded one on both
// stacks, and this guard read only the first document).
//
// S1.8 and S1.9 each made a sentence in `v4/docs/router.md` false by landing a handler, and nothing
// noticed: prose is not a fixture, and the unported sweep (`html/unported.spec.ts`) reads the ROUTE
// TABLE, so a claim about a route the table marks `view` or `users` was outside its filter. D490
// ruled that a slice which changes a route's status owns the documents that state it, and asked for
// a mechanical guard.
//
// The guard reads the document, finds every sentence in the present tense that says a route answers
// 501 (`still answers 501`, `answers 501`), extracts the backticked paths in that sentence, resolves
// each one through `ROUTES` to its handler, and fails when `isHandlerRegistered()` says the handler
// already exists.
//
// Two kinds of claim the resolver cannot check are NAMED here rather than skipped, and the list is
// compared exactly: a new unresolvable claim fails this test instead of disappearing into a green
// run, which is D490's "name it and drop the guard rather than pass on an empty set". The self-test
// at the top proves the resolver still resolves — without it, a parser that stopped reading the
// document would pass vacuously, which is the failure mode the other checkers in this repo
// (`check-capture-list.mjs`, `check-php-ledger.mjs`) also guard against with their own cases.

import { describe, expect, it } from "vitest";
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import docker from "../../../docs/self-host-docker.md?raw";
// The document as text, through Vite's `?raw` (the worker sandbox has no readable filesystem:
// `readFileSync` of the same path fails there, which is why `probes.spec.ts` reads `index.ts` this
// way too).
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import document from "../../docs/router.md?raw";
import { isHandlerRegistered } from "../../src/http/router";
import { ROUTES } from "../../src/http/routes.generated";

/** A document, read as text: a claim is a sentence, and a sentence can wrap lines. */
const flatten = (text: string): string => text.replace(/\s*\n\s*/g, " ");

const DOC = flatten(document as unknown as string);
const DOCKER = flatten(docker as unknown as string);

/**
 * Sentences that claim a 501 in the present tense. Past/hypothetical spellings are not claims
 * ("had been dead forms posting into a 501" is history, not a claim).
 */
const CLAIM = /[^.]*\b(?:still answers|still answer|answers)\s+`?501`?\b[^.]*\./g;

/**
 * The backticked paths the claim is ABOUT: those within `WINDOW` characters of the verb phrase.
 *
 * The window is what separates a claim from a general remark: "`/login`, `/logout` and the consent
 * answer (`/consent`) answer for real, and every other page is P2, so a route without a handler
 * still answers 501" names three ported routes and says nothing about them, and its nearest path is
 * more than 80 characters from the verb — so it resolves to no route and is named as unresolvable
 * instead of being read as a false claim about `/consent`.
 */
const WINDOW = 80;

interface Claim {
	readonly sentence: string;
	readonly paths: readonly string[];
	/** The handlers the named paths resolve to; empty when the claim names no path. */
	readonly handlers: readonly string[];
}

const claimsIn = (text: string): readonly Claim[] =>
	[...text.matchAll(CLAIM)].map((match) => {
		const sentence = (match[0] ?? "").trim();
		// The verb phrase's own offset — `answers 501` is spelled with backticks around the number in
		// both documents (`answers `501``), which is why the window is measured from the verb.
		const verb = /\b(?:still answers|still answer|answers)\s+`?501`?/u.exec(match[0] ?? "");
		const verbAt = (match.index ?? 0) + (verb?.index ?? 0);
		const from = Math.max(0, verbAt - WINDOW);
		const before = text.slice(from, verbAt);
		const paths = [...before.matchAll(/`[^`]*?(\/[A-Za-z0-9_./{}()-]+)`/g)]
			.map((found) => found[1] ?? "")
			.filter((path) => path !== "" && path !== "/")
			.map((path) => path.replace(/^\//, ""));
		const handlers = paths.flatMap((path) =>
			ROUTES.filter((route) => route.path === path || route.path.startsWith(`${path}/`))
				.filter((route) => route.method !== "HEAD")
				.map((route) => route.handler),
		);
		return { sentence, paths, handlers };
	});

/**
 * The claims the resolver cannot check, named by the phrase that identifies them and the reason.
 *
 * All three are true statements about something that is not a single unported route: a controller
 * action whose sentence carries no path (the restore `confirm`, whose row is
 * `api/v1/restores/([0-9]+)/confirm`), a table row describing a whole spec, and the file's opening
 * remark about routes that have no handler at all. The comparison is by phrase, not by whole
 * sentence, because a sentence here wraps lines and contains paths with dots.
 */
const UNRESOLVED: ReadonlyArray<readonly [phrase: string, reason: string]> = [
	[
		"`confirm` is the one restore route that is still unported",
		"a controller action with no path in its sentence",
	],
	[
		"every page route that does not need a session still answers 501",
		"a table row describing what html/unported.spec.ts proves, not one route",
	],
	[
		"every other page is P2, so a route without a handler still answers 501",
		"a statement about routes with no handler, naming three that are ported",
	],
];

describe("docs/router.md's 501 claims", () => {
	it("resolves a claim the way the document writes it", () => {
		// A handler that IS registered: the claim is stale and must be reported.
		const registered = claimsIn("The write (`POST /theme`) still answers 501.");
		expect(registered).toHaveLength(1);
		expect(registered[0]?.handlers.length).toBeGreaterThan(0);
		expect(registered[0]?.handlers.some((handler) => isHandlerRegistered(handler))).toBe(true);

		// A handler that is not: the claim stands.
		const unported = claimsIn("`POST /nowhere` still answers 501.");
		expect(unported[0]?.handlers.some((handler) => isHandlerRegistered(handler))).toBe(false);

		// No path: unresolvable, and named rather than silently dropped.
		const none = claimsIn("It still answers 501.");
		expect(none[0]?.handlers).toEqual([]);
	});

	it("names every claim it cannot resolve, and no more", () => {
		const claims = claimsIn(DOC);
		// The parser must be reading the file: a document that lost its claims (or a parser that
		// stopped at the first) fails here rather than passing on an empty set.
		expect(claims.length).toBeGreaterThanOrEqual(UNRESOLVED.length);
		const unresolved = claims.filter((claim) => claim.handlers.length === 0).map((claim) => claim.sentence);
		expect(unresolved).toHaveLength(UNRESOLVED.length);
		for (const sentence of unresolved) {
			const named = UNRESOLVED.filter(([phrase]) => sentence.includes(phrase));
			expect(named, `unnamed unresolvable claim: ${sentence}`).toHaveLength(1);
		}
		for (const [phrase, reason] of UNRESOLVED) {
			expect(
				unresolved.some((sentence) => sentence.includes(phrase)),
				`named but missing: ${phrase} — ${reason}`,
			).toBe(true);
		}
	});

	it("fails when a claim names a route whose handler is registered", () => {
		// This is the guard itself: S1.8's security triple and S1.9's theme write were both this
		// shape, and the two sentences now say "had been" and "answers since" instead.
		const stale = claimsIn(DOC)
			.filter((claim) => claim.handlers.length > 0)
			.filter((claim) => claim.handlers.some((handler) => isHandlerRegistered(handler)))
			.map((claim) => claim.sentence);
		expect(stale).toEqual([]);
	});
});

describe("docs/self-host-docker.md's 501 claims", () => {
	// D524: this file carried the SAME class of false claim — `GET /backup.zip` "is not ported to v4
	// yet … gets `501`" — and the guard read `v4/docs/router.md` only. Two properties, not one: every
	// claim here must resolve to a route (no new named-unresolvable, which is why the walkthrough's
	// sentences name `/labels` and `/stocktake`), and none of those routes may have a handler.
	it("resolves every claim and names no route that has a handler", () => {
		const claims = claimsIn(DOCKER);
		expect(claims.length).toBeGreaterThan(0);
		const unresolvable = claims.filter((claim) => claim.handlers.length === 0).map((claim) => claim.sentence);
		expect(unresolvable).toEqual([]);
		const stale = claims
			.filter((claim) => claim.handlers.some((handler) => isHandlerRegistered(handler)))
			.map((claim) => claim.sentence);
		expect(stale).toEqual([]);
	});

	it("fails on a claim about a ported route, planted", () => {
		// D179: the guard must be able to fail — the same parser over a sentence this file could hold.
		const planted = claimsIn("The sign-in page (`/login`) still answers 501.");
		expect(planted[0]?.handlers.some((handler) => isHandlerRegistered(handler))).toBe(true);
	});
});
