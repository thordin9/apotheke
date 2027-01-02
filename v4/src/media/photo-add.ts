import { jpegSize } from "../backup/restore-media";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { mediaStore } from "./serve";

export const photoAdd = async (ctx: Ctx): Promise<Response> => {
	const files = (ctx.uploads ?? []).filter(([field]) => field === "photos[]");
	if (!files.length) return new Response(null, { status: 415 });
	const originals = [];
	for (const [, file] of files) {
		if (file.type !== "image/jpeg") return new Response(null, { status: 415 });
		if (file.size > ctx.config.maxUploadMb * 1048576) return new Response(null, { status: 413 });
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (!jpegSize(bytes) || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
			return new Response(null, { status: 422 });
		originals.push({ bytes, name: `${crypto.randomUUID().replaceAll("-", "")}.jpg` });
	}
	const id = Number(ctx.path.split("/")[2]);
	const db = ctx.session.sql;
	if (!(await db.all(statement("SELECT id FROM items WHERE id=?", [id]))).length)
		return new Response(null, { status: 404 });
	const blobs = mediaStore(ctx);
	const written: string[] = [];
	try {
		for (const { bytes, name } of originals) {
			await blobs.put(`images/${name}`, bytes);
			written.push(`images/${name}`);
		}
		await db.batch([
			...originals.map(({ name }) =>
				statement(
					"INSERT INTO item_photos(item_id,file,position,created_at) SELECT ?,?,COALESCE(MAX(position)+1,0),CURRENT_TIMESTAMP FROM item_photos WHERE item_id=?",
					[id, name, id],
				),
			),
			statement("UPDATE items SET image=COALESCE(image,?) WHERE id=?", [originals[0]!.name, id]),
		]);
	} catch (error) {
		await Promise.all(written.map((key) => blobs.delete(key)));
		throw error;
	}
	return new Response(null, { status: 303, headers: { Location: `/item/${id}` } });
};
