// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Delete and Undo (plan §5 S2.2e-4, D473): `modules/Catalog/Controllers/ItemController.php` —
// `delete()` `:251-260` and `undoAction()` `:263-278` — over `ItemRepository::delete()`
// (`catalog/item-repo.ts`), `UndoApply::apply()` (`undo/apply.ts`) and `UndoTokens`.
//
// The two route rows are `routes.generated.ts:184` (`item/([0-9]+)/delete`, `permission: "delete"`)
// and `:185` (`undo`, `permission: "edit"`), `filters: 0`.
//
// `delete()`'s order is v3's and the last line is the point: the snapshot exists only when undo is
// on (`undo_seconds` > 0), the repository's `false` (an item deleted by a concurrent request) writes
// no token, and the token's label is the item's name inside typographic quotes.
//
// `undoAction()` answers three ways: `{ok, action, ids}` for a fetch, `back` when the token carries
// one that matches `#^/\?[^\r\n]*$#D` (a bulk action's, never a delete's), and otherwise the item
// for a single restore or the list for several. A token that is gone throws the 410, so BOTH arms
// are the exception handler's: the error page for a page, `{ok:false,error}` for a fetch.

import { ActivityLogger } from "../activity/logger";
import type { Actor } from "../auth/permission";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { settingsFor } from "../catalog/item-page";
import { deleteItem, getItem } from "../catalog/item-repo";
import { intPost, refused, str, wantsJson } from "../catalog/item-save-page";
import type { Ctx } from "../http/filters";
import { mediaStore } from "../media/serve";
import { clockFrom } from "../platform/clock";
import { applyUndo } from "../undo/apply";
import { UndoTokens } from "../undo/tokens";

/** `POST /item/{id}/delete` `:251-260`. */
export const itemDelete = async (ctx: Ctx): Promise<Response> => {
	const matched = /^\/item\/(\d+)\/delete$/.exec(ctx.path);
	const id = matched === null ? intPost(ctx.post, "id") : Number(matched[1]);
	const item = await getItem(ctx.session.sql, id);
	try {
		if (item === null) {
			throw new UserError("Item not found.", 404);
		}
		const values = await (await settingsFor(ctx)).values();
		const clock = clockFrom(ctx.config.appClock);
		const undo = new UndoTokens(ctx.session.sql, Number(values["undo_seconds"] ?? 30), clock.stamp());
		const snap = undo.enabled() ? await undo.snapshot([item.id]) : [];
		const actor: Actor | null = ctx.actor;
		const history = new ActivityLogger(
			() => (actor === null || actor.username === "" ? null : actor.username),
			clock.stamp(),
		);
		const deleted = await deleteItem({
			sql: ctx.session.sql,
			item,
			history,
			// `$snap !== []`: with undo on, the token owns the files and the delete keeps them.
			keepFiles: snap.length > 0,
			blobs: mediaStore(ctx),
		});
		// `$token` is null when undo is off, when nothing was snapshotted, and when the delete lost a
		// race — three causes, one answer, and the capture has the first and the third.
		const token = deleted
			? await undo.create("delete", `Deleted \u201c${item.name}\u201d`, snap, {}, UndoTokens.files(snap))
			: null;
		return redirectTo(ctx, `/?deleted=1${token === null ? "" : `&undo=${token}`}`);
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return refused(ctx, error.status, error.message);
	}
};

/** `POST /undo` `:263-278`. */
export const itemUndo = async (ctx: Ctx): Promise<Response> => {
	try {
		const values = await (await settingsFor(ctx)).values();
		const clock = clockFrom(ctx.config.appClock);
		const tokens = new UndoTokens(ctx.session.sql, Number(values["undo_seconds"] ?? 30), clock.stamp());
		await tokens.prune();
		const actor: Actor | null = ctx.actor;
		const history = new ActivityLogger(
			() => (actor === null || actor.username === "" ? null : actor.username),
			clock.stamp(),
		);
		const applied = await applyUndo(str(ctx.post, "token"), {
			sql: ctx.session.sql,
			tokens,
			now: clock.stamp(),
			history,
		});
		const n = applied.ids.length;
		if (wantsJson(ctx)) {
			return jsonBody({ ok: true, action: applied.action, ids: applied.ids });
		}
		if (applied.back !== "" && /^\/\?[^\r\n]*$/.test(applied.back)) {
			return redirectTo(ctx, `${applied.back}&undone=${n}`);
		}
		return redirectTo(ctx, n === 1 ? `/item/${applied.ids[0]}?undone=1` : `/?undone=${n}`);
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return refused(ctx, error.status, error.message);
	}
};

/** `CatalogController::json()` `:66-72`: `application/json; charset=utf-8` and `no-store`, no page cache. */
const jsonBody = (data: unknown): Response =>
	new Response(JSON.stringify(data), {
		status: 200,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});
