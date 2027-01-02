import { validAttachmentName } from "../backup/dump";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { mediaStore } from "./serve";

export const attachmentDownload = async (ctx: Ctx): Promise<Response> => {
	const [row] = await ctx.session.sql.all(
		statement("SELECT file,name FROM item_attachments WHERE id=?", [Number(ctx.path.split("/")[2])]),
	);
	if (!row || !validAttachmentName(row.file)) return new Response(null, { status: 404 });
	const bytes = await mediaStore(ctx).get(`files/${row.file}`);
	if (!bytes) return new Response(null, { status: 404 });
	const name = String(row.name).replace(/[^A-Za-z0-9._ -]/g, "_");
	const mime: Record<string, string> = {
		jpg: "image/jpeg",
		png: "image/png",
		webp: "image/webp",
		pdf: "application/pdf",
	};
	return new Response(ctx.request.method === "HEAD" ? null : bytes, {
		headers: {
			"Content-Type": mime[row.file.split(".")[1] ?? ""] ?? "application/octet-stream",
			"Content-Disposition": `attachment; filename="${name}"`,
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
		statement("SELECT file FROM item_attachments WHERE item_id=? AND id=?", params),
	);
	if (!row || !validAttachmentName(row.file)) return new Response(null, { status: 404 });
	await ctx.session.sql.batch([statement("DELETE FROM item_attachments WHERE item_id=? AND id=?", params)]);
	await mediaStore(ctx).delete(`files/${row.file}`);
	return new Response(null, { status: 303, headers: { Location: `/item/${item}#attachments` } });
};
