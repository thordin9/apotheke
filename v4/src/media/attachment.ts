import { ActivityLogger } from "../activity/logger";
import { validAttachmentName } from "../backup/dump";
import { wantsJson } from "../catalog/item-save-page";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { clockFrom } from "../platform/clock";
import { mediaStore } from "./serve";

export const attachmentDownload = async (ctx: Ctx): Promise<Response> => {
	const [row] = await ctx.session.sql.all(
		statement("SELECT file,name FROM item_attachments WHERE id=?", [Number(ctx.path.split("/")[2])]),
	);
	if (!row || !validAttachmentName(row.file)) return new Response(null, { status: 404 });
	const bytes = await mediaStore(ctx).get(`files/${row.file}`);
	if (!bytes) return new Response(null, { status: 404 });
	const name = String(row.name).replace(/[^A-Za-z0-9._ -]+/g, "_");
	const encoded = encodeURIComponent(String(row.name)).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	const mime: Record<string, string> = {
		jpg: "image/jpeg",
		png: "image/png",
		webp: "image/webp",
		pdf: "application/pdf",
	};
	return new Response(ctx.request.method === "HEAD" ? null : bytes, {
		headers: {
			"Content-Type": mime[row.file.split(".")[1] ?? ""] ?? "application/octet-stream",
			"Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encoded}`,
			"Content-Length": String(bytes.byteLength),
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
		},
	});
};
export const attachmentRemove = async (ctx: Ctx): Promise<Response> => {
	const [, , item, , aid] = ctx.path.split("/");
	const params = [Number(item), Number(aid)];
	const [row] = await ctx.session.sql.all(
		statement(
			"SELECT a.file,a.name,i.name AS item_name FROM item_attachments a JOIN items i ON i.id=a.item_id WHERE a.item_id=? AND a.id=?",
			params,
		),
	);
	if (!row || !validAttachmentName(row.file)) return new Response(null, { status: 404 });
	const unit = [statement("DELETE FROM item_attachments WHERE item_id=? AND id=?", params)];
	new ActivityLogger(() => ctx.actor?.username || null, clockFrom(ctx.config.appClock).stamp()).queue(unit, {
		itemId: Number(item),
		itemName: String(row.item_name),
		action: "attachment",
		details: { change: "removed", file: row.name },
	});
	await ctx.session.sql.batch(unit);
	await mediaStore(ctx).delete(`files/${row.file}`);
	if (wantsJson(ctx)) {
		const [count] = await ctx.session.sql.all(
			statement("SELECT COUNT(*) AS n FROM item_attachments WHERE item_id=?", [Number(item)]),
		);
		return Response.json({ ok: true, count: Number(count?.n) });
	}
	return new Response(null, { status: 303, headers: { Location: `/item/${item}#attachments` } });
};
