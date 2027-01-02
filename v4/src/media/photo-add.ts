import { jpegSize } from "../backup/restore-media";
import { settingsFor } from "../catalog/item-page";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { mediaStore } from "./serve";

const add = async (ctx: Ctx, attachment: boolean): Promise<Response> => {
	const files = (ctx.uploads ?? []).filter(([field]) =>
		attachment ? field === "files[]" || field === "file" : field === "photos[]",
	);
	if (!files.length) return new Response(null, { status: 415 });
	const id = Number(ctx.path.split("/")[2]);
	const db = ctx.session.sql;
	if (!(await db.all(statement("SELECT id FROM items WHERE id=?", [id]))).length)
		return new Response(null, { status: 404 });
	const values = await (await settingsFor(ctx)).values();
	const maxMb = Math.min(
		ctx.config.maxUploadMb,
		attachment ? Number(values.attach_max_mb) : ctx.config.maxUploadMb,
	);
	const table = attachment ? "item_attachments" : "item_photos";
	const [count] = await db.all(statement(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id=?`, [id]));
	if (Number(count?.n) + files.length > Number(attachment ? values.attach_max_per_item : values.max_photos))
		return new Response(null, { status: 422 });
	if (attachment && values.attach_types === "pdf") return new Response(null, { status: 415 });
	const prefix = attachment ? "files/" : "images/";
	const originals = [];
	for (const [, file] of files) {
		if (file.type !== "image/jpeg") return new Response(null, { status: 415 });
		if (file.size > maxMb * 1048576) return new Response(null, { status: 413 });
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (!jpegSize(bytes) || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
			return new Response(null, { status: 422 });
		const base =
			(file.name.split(/[\\/]/).pop() ?? "")
				.replace(/\.[^.]+$/, "")
				.replace(/[^\p{L}\p{N}._ -]/gu, "_")
				.slice(0, 110) || "file";
		originals.push({ bytes, display: `${base}.jpg`, name: `${crypto.randomUUID().replaceAll("-", "")}.jpg` });
	}
	const blobs = mediaStore(ctx);
	const written: string[] = [];
	try {
		for (const { bytes, name } of originals) {
			await blobs.put(`${prefix}${name}`, bytes);
			written.push(`${prefix}${name}`);
		}
		await db.batch(
			attachment
				? originals.map(({ name, display, bytes }) =>
						statement(
							"INSERT INTO item_attachments(item_id,file,name,mime,size,created_at) VALUES(?,?,?,'image/jpeg',?,CURRENT_TIMESTAMP)",
							[id, name, display, bytes.length],
						),
					)
				: [
						...originals.map(({ name }) =>
							statement(
								"INSERT INTO item_photos(item_id,file,position,created_at) SELECT ?,?,COALESCE(MAX(position)+1,0),CURRENT_TIMESTAMP FROM item_photos WHERE item_id=?",
								[id, name, id],
							),
						),
						statement("UPDATE items SET image=COALESCE(image,?) WHERE id=?", [originals[0]?.name, id]),
					],
		);
	} catch (error) {
		await Promise.all(written.map((key) => blobs.delete(key)));
		throw error;
	}
	return new Response(null, {
		status: 303,
		headers: { Location: `/item/${id}${attachment ? "#attachments" : ""}` },
	});
};

export const photoAdd = (ctx: Ctx) => add(ctx, false);
export const attachmentAdd = (ctx: Ctx) => add(ctx, true);
