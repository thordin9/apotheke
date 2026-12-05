// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The Manage pages, end to end (plan §5 S2.2d): `modules/Taxonomy/Controllers/ManageController.php`,
// 232 lines — `index()` `:26-40`, `create()` `:42-63`, `confirmDelete()` `:65-80`, `act()` `:82-140`,
// `notFound()` `:142-146`, `kind()` `:148-151`, `entry()` `:154-157`, `failed()` `:160-167`,
// `post()` `:170-175`, `castInt()` `:178-181` — over `taxonomy/repo.ts` and `taxonomy/manage-view.ts`.
//
// Both kinds go through ONE path: `kind()` reads the route's first segment (`Kind::fromSegment()`),
// and every branch below reads the kind's config rather than carrying a copy of the words.
//
// The answers, and which of v3's layers produces each:
//
//   * a page is `page()` `:200-206` — `text/html; charset=UTF-8`, `no-store`, and the page's security
//     headers; a refusal the user can fix (`failed()` `:160-167`) is the SAME page at 422 with the
//     message in its `.err` line;
//   * a redirect is `redirectTo()` `:191-198` — 303 + `Location`, or `{ok, redirect}` for a fetch;
//   * anything thrown and not caught (`'Page not found.'`, `'<One> not found.'`, `'Pick a location.'`,
//     `'Pick another <one> …'`) reaches v3's exception handler, which answers the app's error page with
//     CI4's own `no-store, max-age=0, no-cache` — that is `refusedPage()` here, as on `/filters`.
//
// `notFound()` `:142-146` is the handler FOUR GET rows and FOUR POST rows share (`/locations/12`,
// `/locations/12/rename` by GET, and their category twins): it checks the entry exists and then says
// `Page not found.` — so an unknown id and a known one that takes no GET are different answers, which
// is the whole point of giving the row its own handler.

import { ActivityLogger } from "../activity/logger";
import { pageSettings, REDIRECT_CACHE_CONTROL } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { viewerOf } from "../control-panel/sections";
import { bodyClasses } from "../html/menu";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import type { FormPost } from "../http/form";
import { html, PAGE_HEADERS } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { type ManageEntry, ManageView } from "./manage-view";
import {
	all as allOf,
	createUnder,
	fromSegment,
	get as getEntry,
	type Kind,
	kindConfig,
	locationPath,
	noneCount,
	removeEntry,
	rename as renameEntry,
	setDefault,
	setParent,
} from "./repo";
import type { TreeRow } from "./tree";

/** `str()` of a posted field: `post()` `:170-175`, where an array reads as `"Array"`. */
const post = (form: FormPost, name: string): string => {
	const all = form.all(name);
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** `castInt()` `:178-181`: `(int)` of a posted value — an array is 0 when empty, else 1. */
const castInt = (form: FormPost, name: string): number => {
	const all = form.all(name);
	if (all.length > 1) {
		return 1;
	}
	const n = Number.parseInt(all[0] ?? "", 10);
	return Number.isNaN(n) ? 0 : n;
};

/** `WantsJson::check()` `:10-14`. */
const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** `ctype_digit()`, on a string that may be empty (v3 guards the empty case separately). */
const DIGITS = /^[0-9]+$/;

/** The exception handler's page (`PlainHandler::render()` `:106-137`). */
const refusedPage = (ctx: Ctx, status: number, message: string): Response =>
	html(errorPage({ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) }, message), status, {
		"Cache-Control": REDIRECT_CACHE_CONTROL,
	});

/** `page()` `:200-206`: the page, its status, `no-store`. */
const page = (body: string, status = 200): Response => html(body, status);

/** `json()` `:209-215`: the page headers, a JSON body, `no-store`. */
const pageJson = (data: unknown, status = 200): Response =>
	new Response(JSON.stringify(data), {
		status,
		headers: {
			...PAGE_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});

/** `redirectTo()` `:191-198`: 303 + `Location`, or `{ok, redirect}` for a fetch. */
const redirectTo = (ctx: Ctx, to: string): Response =>
	wantsJson(ctx)
		? pageJson({ ok: true, redirect: to })
		: new Response(null, {
				status: 303,
				headers: {
					...PAGE_HEADERS,
					Location: to,
					"Content-Type": "text/html; charset=UTF-8",
					"Cache-Control": REDIRECT_CACHE_CONTROL,
				},
			});

/** `kind()` `:148-151`: the route's first segment, or `Page not found.` — the route regex makes the
 * `null` branch unreachable, and it is here rather than implied. */
const kindOf = (ctx: Ctx): Kind => {
	const segment = ctx.path.split("/")[1] ?? "";
	const kind = fromSegment(segment);
	if (kind === null) {
		throw new UserError("Page not found.", 404);
	}
	return kind;
};

/** `entry()` `:154-157`: the entry, or `<One> not found.` — which the exception handler renders. */
const entryOf = async (ctx: Ctx, kind: Kind, id: number): Promise<TreeRow> => {
	const entry = await getEntry(ctx.session.sql, kind, id);
	if (entry === null) {
		throw new UserError(`${kindConfig(kind).One} not found.`, 404);
	}
	// `get()` answers the flat row; the page reads `path`/`depth`/`total` only from `all()`.
	return (
		(await allOf(ctx.session.sql, kind)).find((row) => row.id === id) ?? {
			...entry,
			depth: 0,
			path: entry.name,
			total: entry.n,
		}
	);
};

/** `failed()` `:160-167`: the list page at 422 with the sentence, or `{ok:false}` for a fetch. */
const failed = async (ctx: Ctx, kind: Kind, error: UserError): Promise<Response> => {
	if (wantsJson(ctx)) {
		return pageJson({ ok: false, error: error.message }, 422);
	}
	return page(await renderList(ctx, kind, error.message, null), 422);
};

/** `ManageView::manage()` with the reads it needs: both kinds, error line or toast. */
const renderList = async (
	ctx: Ctx,
	kind: Kind,
	error: string | null,
	toast: string | null,
): Promise<string> => {
	const sql = ctx.session.sql;
	const view = new ManageView(
		{ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) },
		viewerOf(ctx),
	);
	return view.manage(kind, await allOf(sql, kind), await noneCount(sql, kind), error, toast);
};

/** The activity writer for this request — `current_actor()`: the account's name, or none for a guest. */
const historyFor = (ctx: Ctx): ActivityLogger => {
	// `current_actor()` (`Services.php:544-553`): the account's name, and `null` for the anonymous
	// admin (sign-in off) or a guest-browsing visitor — both of which `resolveActor` marks `guest`.
	const actor = ctx.actor;
	return new ActivityLogger(
		() => (actor !== null && !actor.guest && actor.username !== "" ? actor.username : null),
		clockFrom(ctx.config.appClock).stamp(),
	);
};

/** v3's exception handler, as a wrapper: a `UserError` no branch caught becomes the error page. */
const refusals =
	(handler: (ctx: Ctx) => Promise<Response>) =>
	async (ctx: Ctx): Promise<Response> => {
		try {
			return await handler(ctx);
		} catch (error) {
			if (error instanceof UserError) {
				return refusedPage(ctx, error.status, error.message);
			}
			throw error;
		}
	};

/** `index()` `:26-40`: the list, with its `?done=` toast and nothing else. */
export const manageIndex = refusals(async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const kind = kindOf(ctx);
	const t = kindConfig(kind);
	const done = ctx.url.searchParams.getAll("done");
	const which = done.length > 1 ? "Array" : (done[0] ?? "");
	const toast =
		which === "added"
			? `${t.One} added`
			: which === "exists"
				? `That ${t.one} already exists`
				: which === "renamed"
					? `${t.One} renamed`
					: which === "default"
						? `Default ${t.one} set`
						: which === "nodefault"
							? "Default cleared"
							: which === "deleted"
								? `${t.One} deleted`
								: which === "moved"
									? `${t.One} moved`
									: null;
	return page(await renderList(ctx, kind, null, toast));
});

/** `create()` `:42-63`: add (an existing name is found, not added twice). */
export const manageCreate = refusals(async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const kind = kindOf(ctx);
	const t = kindConfig(kind);
	const sql = ctx.session.sql;
	const rawParent = post(ctx.post, "parent");
	const parent = kind === "location" && DIGITS.test(rawParent) ? Number(rawParent) : null;
	let created: { id: number; name: string; created: boolean };
	try {
		if (parent !== null && (await getEntry(sql, "location", parent)) === null) {
			throw new UserError("That parent location no longer exists.", 422);
		}
		created = await createUnder(
			sql,
			kind,
			post(ctx.post, "name"),
			parent,
			clockFrom(ctx.config.appClock).stamp(),
		);
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return failed(ctx, kind, error);
	}
	if (wantsJson(ctx)) {
		return pageJson({ ok: true, id: created.id, name: created.name, created: created.created });
	}
	return redirectTo(ctx, `${t.path}?done=${created.created ? "added" : "exists"}#${t.param}-${created.id}`);
});

/** `confirmDelete()` `:65-80`: what happens to the items, and to the sub-locations. */
export const manageConfirmDelete = refusals(async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const kind = kindOf(ctx);
	const sql = ctx.session.sql;
	const id = Number(ctx.path.split("/")[2] ?? "");
	const entry = await entryOf(ctx, kind, id);
	const all = await allOf(sql, kind);
	const others = all.filter((row) => row.id !== id);
	const view = new ManageView(
		{ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) },
		viewerOf(ctx),
	);
	let shaped: ManageEntry = entry;
	if (kind === "location") {
		const me = all.find((row) => row.id === id);
		shaped = {
			...entry,
			children: all.filter((row) => row.parent_id === id).length,
			parent_name: me !== undefined && me.parent_id !== null ? await locationPath(sql, me.parent_id) : "",
		};
	}
	return page(view.confirmDelete(kind, shaped, others));
});

/** `act()` `:82-140`: rename, default, parent (locations only) and delete. */
export const manageAct = refusals(async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const kind = kindOf(ctx);
	const t = kindConfig(kind);
	const sql = ctx.session.sql;
	const parts = ctx.path.split("/");
	const id = Number(parts[2] ?? "");
	const act = parts[3] ?? "";
	const entry = await entryOf(ctx, kind, id);
	const anchor = `#${t.param}-${id}`;

	if (act === "rename") {
		try {
			await renameEntry(sql, kind, id, post(ctx.post, "name"));
		} catch (error) {
			if (!(error instanceof UserError)) {
				throw error;
			}
			return failed(ctx, kind, error);
		}
		return redirectTo(ctx, `${t.path}?done=renamed${anchor}`);
	}

	if (act === "parent") {
		if (kind !== "location") {
			throw new UserError("Page not found.", 404);
		}
		const raw = post(ctx.post, "parent");
		if (raw !== "" && !DIGITS.test(raw)) {
			throw new UserError("Pick a location.", 422);
		}
		try {
			await setParent(sql, id, raw === "" ? null : Number(raw));
		} catch (error) {
			if (!(error instanceof UserError)) {
				throw error;
			}
			return failed(ctx, kind, error);
		}
		if (wantsJson(ctx)) {
			return pageJson({ ok: true, path: await locationPath(sql, id) });
		}
		return redirectTo(ctx, `${t.path}?done=moved${anchor}`);
	}

	if (act === "default") {
		const on = (ctx.post.all("on")[0] ?? "1") === "1";
		await setDefault(sql, kind, id, on);
		return redirectTo(ctx, `${t.path}?done=${on ? "default" : "nodefault"}${anchor}`);
	}

	// delete
	const action = post(ctx.post, "action");
	let target: number | null = null;
	if (action === "move") {
		target = castInt(ctx.post, "target");
		if (target === id || (await getEntry(sql, kind, target)) === null) {
			throw new UserError(`Pick another ${t.one} to move the items to.`, 422);
		}
	} else if (action !== "unassign" && entry.n > 0) {
		// No explicit choice: never drop assignments silently – ask first.
		return redirectTo(ctx, `${t.path}/${id}/delete`);
	}
	await removeEntry(sql, kind, id, target, historyFor(ctx));
	return redirectTo(ctx, `${t.path}?done=deleted`);
});

/** `notFound()` `:142-146`: the entry must exist, then `Page not found.` — for both verbs. */
export const manageNotFound = refusals(async (ctx: Ctx): Promise<Response> => {
	const kind = kindOf(ctx);
	await entryOf(ctx, kind, Number(ctx.path.split("/")[2] ?? ""));
	throw new UserError("Page not found.", 404);
});
