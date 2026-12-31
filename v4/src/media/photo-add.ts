import { jpegSize } from "../backup/restore-media";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { mediaStore } from "./serve";

export const photoAdd = async (ctx: Ctx): Promise<Response> => {
	const file = ctx.files.get("photos[]");
	if (file?.type !== "image/jpeg") return new Response(null, { status: 415 });
	if (file.size > ctx.config.maxUploadMb * 1048576) return new Response(null, { status: 413 });
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (!jpegSize(bytes) || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
		return new Response(null, { status: 422 });
	const id = Number(ctx.path.split("/")[2]);
	const db = ctx.session.sql;
	if (!(await db.all(statement("SELECT id FROM items WHERE id=?", [id]))).length)
		return new Response(null, { status: 404 });
	const name = `${crypto.randomUUID().replaceAll("-", "")}.jpg`;
	const blobs = mediaStore(ctx);
	await blobs.put(`images/${name}`, bytes);
	try {
		await db.batch([
			statement(
				"INSERT INTO item_photos(item_id,file,position,created_at) SELECT ?,?,COALESCE(MAX(position)+1,0),CURRENT_TIMESTAMP FROM item_photos WHERE item_id=?",
				[id, name, id],
			),
			statement("UPDATE items SET image=COALESCE(image,?) WHERE id=?", [name, id]),
		]);
	} catch (error) {
		await blobs.delete(`images/${name}`);
		throw error;
	}
	return new Response(null, { status: 303, headers: { Location: `/item/${id}` } });
};
