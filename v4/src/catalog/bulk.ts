import { ActivityLogger } from "../activity/logger";
import { allows } from "../auth/permission";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Row, type Sql, type Statement, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { tags, tagsOf } from "../import-export/imports";
import { mediaStore } from "../media/serve";
import { clockFrom } from "../platform/clock";
import { fold } from "../platform/text";
import { get } from "../taxonomy/repo";
import { set as setTags } from "../taxonomy/tags";
import { type Snapshot, UndoTokens } from "../undo/tokens";
import { settingsFor, shellFor } from "./item-page";
import { deleteStoredAttachment, deleteStoredImage } from "./item-repo";
import { refused } from "./item-save-page";
import { ListView } from "./list-view";

export async function bulk(ctx: Ctx) {
	const action = ctx.post.get("action");
	const permission = action === "labels" || action === "move" || action === "delete" ? action : "edit";
	if (!allows(ctx.actor, permission)) return refused(ctx, 403, "You do not have permission to do that.");
	const fields = [...ctx.post.keys()].filter((k) => /^ids(?:\[\d*\])?$/.test(k));
	const ids = [
		...new Set(
			fields
				.flatMap((k) => ctx.post.all(k))
				.map(Number)
				.filter((x) => Number.isSafeInteger(x) && x > 0),
		),
	];
	if (!ids.length) return refused(ctx, 422, "Select at least one item.");
	if (ids.length > 500) return refused(ctx, 422, "Select at most 500 items at once.");
	if (action === "labels") return redirectTo(ctx, `/labels?ids=${ids.join(",")}`);
	if (!action || !["move", "category", "tag_add", "tag_remove", "delete"].includes(action))
		return refused(ctx, 422, "Unknown bulk action.");
	const raw = ctx.post.get("back") ?? "";
	const params = new URLSearchParams(/^\/\?[^\r\n]*$/.test(raw) ? raw.slice(2) : "select=1");
	for (const key of ["undo", "undone", "bulk_done", "bulk_act"]) params.delete(key);
	const back = "/?" + params.toString();
	const sql = ctx.session.sql;
	const seconds = Number((await (await settingsFor(ctx)).values()).undo_seconds ?? 30);
	const selected = await selection(sql, ids);
	if (action === "delete" && ctx.post.get("confirm") !== "1") {
		if (!selected.length) return refused(ctx, 422, "Select at least one item.");
		return confirmDelete(ctx, selected, back, seconds);
	}
	const history = new ActivityLogger(
		() => ctx.actor?.username || null,
		clockFrom(ctx.config.appClock).stamp(),
	);
	try {
		const undo = new UndoTokens(sql, seconds, history.now);
		const token = await applyBulk(sql, selected, action, ctx.post, back, history, undo);
		if (action === "delete" && !undo.enabled()) {
			const store = mediaStore(ctx);
			for (const [type, file] of UndoTokens.files(selected))
				await (type === "img" ? deleteStoredImage : deleteStoredAttachment)(store, file);
		}
		return redirectTo(
			ctx,
			`${back}&bulk_done=${selected.length}&bulk_act=${action}${token ? "&undo=" + token : ""}`,
		);
	} catch (error) {
		if (error instanceof UserError) return refused(ctx, error.status, error.message);
		if (error instanceof GuardFailed)
			return refused(ctx, 409, "The selection changed. Reload and try again.");
		throw error;
	}
}

export type Selected = Snapshot & { location: string; category: string; tagIds: number[] };
// A single consistent read for the whole selection, even with 500 ids.
// The child arrays also serve as preconditions for the atomic write.
const tagList =
	"(SELECT json_group_array(json_array(id,name)) FROM (SELECT t.id,t.name FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id=i.id ORDER BY t.name))";
const photoList =
	"(SELECT json_group_array(json_object('file',file,'position',position,'created_at',created_at)) FROM (SELECT * FROM item_photos WHERE item_id=i.id ORDER BY position,id))";
const attachmentList =
	"(SELECT json_group_array(json_object('file',file,'name',name,'mime',mime,'size',size,'created_at',created_at)) FROM (SELECT * FROM item_attachments WHERE item_id=i.id ORDER BY id))";
export async function selection(sql: Sql, ids: number[]): Promise<Selected[]> {
	const rows = await sql.all(
		statement(
			`SELECT i.*,l.name AS location,c.name AS category,${tagList} AS tagList,${photoList} AS photoList,${attachmentList} AS attachmentList FROM json_each(?) j JOIN items i ON i.id=j.value LEFT JOIN locations l ON l.id=i.location_id LEFT JOIN categories c ON c.id=i.category_id ORDER BY j.key`,
			[JSON.stringify(ids)],
		),
	);
	return rows.map(({ location, category, tagList, photoList, attachmentList, ...row }) => {
		const pairs = JSON.parse(String(tagList)) as [number, string][];
		return {
			row,
			location: String(location ?? ""),
			category: String(category ?? ""),
			tags: pairs.map((t) => t[1]),
			tagIds: pairs.map((t) => t[0]),
			photos: JSON.parse(String(photoList)) as Row[],
			attachments: JSON.parse(String(attachmentList)) as Row[],
		};
	});
}

function confirmDelete(ctx: Ctx, items: Selected[], back: string, seconds: number) {
	const shell = shellFor(ctx);
	return html(
		pageStart(shell, "Delete items") +
			`
<header class="top top-simple"><div class="bar">
<a class="btn btn-ghost btn-round" href="${e(back)}" aria-label="Back">${icon("back")}</a>
<h1 class="title-sm">Delete items</h1><span class="spacer"></span></div></header>
<main class="wrap narrow"><h2 class="item-name">Delete ${ListView.itemNoun(items.length)}?</h2>
<p class="lead">Their photos are deleted too. The history keeps a record. ${seconds > 0 ? `You can undo this for ${seconds} seconds afterwards.` : "This can’t be undone."}</p>
<ul class="bulklist" id="bulklist">${items.map(({ row, location }) => `<li>${e(String(row.name))}${location ? ` <span class="hint">· ${e(location)}</span>` : ""}</li>`).join("")}</ul>
<form method="post" action="/bulk" class="itemform" id="bulkdel">
<input type="hidden" name="csrf" value="${e(shell.csrf)}">
<input type="hidden" name="action" value="delete"><input type="hidden" name="confirm" value="1">
<input type="hidden" name="back" value="${e(back)}">
${items.map(({ row }) => `<input type="hidden" name="ids[]" value="${Number(row.id)}">`).join("")}
<div class="actionbar actionbar-form"><div class="actionbar-in"><a class="btn" href="${e(back)}">Cancel</a>
<button class="btn btn-danger-solid" id="bulk-confirm">${icon("trash")} Delete ${items.length}</button></div></div></form></main>` +
			pageEnd(shell),
	);
}

export async function applyBulk(
	sql: Sql,
	items: Selected[],
	action: string,
	post: ReadonlyMap<string, string>,
	back: string,
	history: ActivityLogger,
	undo: UndoTokens,
) {
	const steps: Statement[] = [];
	const kind = action === "move" ? "location" : action === "category" ? "category" : null;
	const raw = post.get(kind + "_id") ?? "";
	const target = kind && /^\d+$/.test(raw) ? Number(raw) : null;
	const name = kind && target !== null ? (await get(sql, kind, target))?.name : "";
	if (name === undefined) throw new UserError(`That ${kind} no longer exists.`, 422);
	const added = action === "tag_add" ? tags(post.get("tags") ?? "") : [];
	if (action === "tag_add" && !added.length) throw new UserError("Enter at least one tag to add.", 422);
	const token = undo.enabled() && items.length ? undo.newToken() : null;
	if (token) {
		const snap = items.map(({ row, tags, photos, attachments }) => ({ row, tags, photos, attachments }));
		const record = undo.row(
			token,
			action,
			ListView.bulkToast(items.length, action),
			snap,
			{ back },
			action === "delete" ? UndoTokens.files(snap) : [],
		);
		const values = [
			record.token,
			record.action,
			record.label,
			record.payload,
			record.files,
			record.created_at,
			record.expires_at,
		];
		const insert =
			"INSERT INTO undo_tokens (token,action,label,payload,files,created_at,expires_at) VALUES (?,?,?,?,?,?,?)";
		if (
			new TextEncoder().encode(insert + values.map((v) => "'" + v.replaceAll("'", "''") + "'").join(""))
				.length > 100000
		)
			throw new UserError("This selection is too large to undo at once. Select fewer items.", 422);
		await undo.prune();
		steps.push(statement(insert, values));
	}
	for (const { row, location, category, tags: old, tagIds, photos, attachments } of items) {
		const id = Number(row.id);
		const item = { itemId: id, itemName: String(row.name) };
		steps.push(unchanged({ row, location, category, tags: old, tagIds, photos, attachments }));
		if (action === "delete") {
			history.queue(steps, {
				...item,
				action: "deleted",
				details: { ...(location ? { location } : {}), quantity: row.quantity, bulk: true },
			});
			steps.push(statement("DELETE FROM items WHERE id=?", [id]));
			continue;
		}
		if (kind) {
			if (kind === "location" && row.location_id !== target)
				history.queue(steps, { ...item, action: "moved", details: { from: location, to: name } });
			if (kind === "category" && category !== name)
				history.queue(steps, {
					...item,
					action: "edited",
					details: { changes: { category: [category, name] } },
				});
			steps.push(
				statement(`UPDATE items SET ${kind}_id=?,updated_at=? WHERE id=?`, [target, history.now, id]),
			);
		} else {
			const next =
				action === "tag_add"
					? tagsOf([...old, ...added])
					: old.filter((_, i) => tagIds[i] !== Number(post.get("tag_id")));
			const change = [old.join(", "), next.join(", ")];
			if (change[0] !== change[1])
				history.queue(steps, { ...item, action: "edited", details: { changes: { tags: change } } });
			await setTags(sql, id, next, history.now, steps);
			const search = fold([row.name, row.notes, row.serial, row.barcode, ...next].join("\n"));
			steps.push(statement("UPDATE items SET search=?,updated_at=? WHERE id=?", [search, history.now, id]));
		}
	}
	steps.push(statement("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM item_tags)"));
	await runUnit(sql, steps);
	return token;
}

export function unchanged({ row, tags: old, tagIds, photos, attachments }: Selected) {
	// Compare every stored column, including changes within the same clock second.
	const columns = Object.keys(row);
	if (!columns.every((c) => /^[a-z_][a-z_0-9]*$/i.test(c))) throw new Error("Unexpected item column");
	return guard(
		`NOT EXISTS (SELECT 1 FROM items i WHERE ${columns.map((c) => `i."${c}" IS ?`).join(" AND ")} AND ${tagList}=? AND ${photoList}=? AND ${attachmentList}=?)`,
		[
			...Object.values(row),
			JSON.stringify(old.map((tag, i) => [tagIds[i], tag])),
			JSON.stringify(photos),
			JSON.stringify(attachments),
		],
	);
}
