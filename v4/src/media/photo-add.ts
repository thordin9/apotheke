import { ActivityLogger } from "../activity/logger";
import { validPhotoName } from "../backup/dump";
import { settingsFor } from "../catalog/item-page";
import { refused, wantsJson } from "../catalog/item-save-page";
import { guard, isGuardFailure } from "../db/guard";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { clockFrom } from "../platform/clock";
import { originalType } from "./original";
import { passivePdf } from "./passive-pdf";
import { mediaStore } from "./serve";

const add = async (ctx: Ctx, attachment: boolean): Promise<Response> => {
	const files = (ctx.uploads ?? []).filter(([field]) =>
		attachment ? field === "files[]" || field === "file" : field === "photos[]" || field === "photo",
	);

	const id = Number(ctx.path.split("/")[2]);
	const db = ctx.session.sql;
	const [item] = await db.all(statement("SELECT name FROM items WHERE id=?", [id]));
	if (!item) return new Response(null, { status: 404 });
	if (!files.length)
		return attachment ? new Response(null, { status: 415 }) : refused(ctx, 422, "Choose a photo to add.");
	const values = await (await settingsFor(ctx)).values();
	const maxMb = Math.min(
		ctx.config.maxUploadMb,
		attachment ? Number(values.attach_max_mb) : ctx.config.maxUploadMb,
	);
	const table = attachment ? "item_attachments" : "item_photos";
	const [count] = await db.all(statement(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id=?`, [id]));
	const limit = Number(attachment ? values.attach_max_per_item : values.max_photos);
	const overLimit = (status: number) =>
		attachment
			? new Response(null, { status })
			: refused(ctx, status, `An item can have at most ${limit} photos.`);
	if (Number(count?.n) + files.length > limit) return overLimit(422);
	const prefix = attachment ? "files/" : "images/";
	const originals = [];
	for (const [, file] of files) {
		if (attachment && values.attach_types === "images" && file.type === "application/pdf")
			return new Response(null, { status: 415 });
		if (attachment && values.attach_types === "pdf" && file.type !== "application/pdf")
			return new Response(null, { status: 415 });
		if (
			!(attachment ? ["image/jpeg", "image/png", "image/webp", "application/pdf"] : ["image/jpeg"]).includes(
				file.type,
			)
		)
			return new Response(null, { status: 415 });
		if (file.size > maxMb * 1048576) return new Response(null, { status: 413 });
		const bytes = new Uint8Array(await file.arrayBuffer());
		const pdf = file.type === "application/pdf";
		const ext = pdf ? (passivePdf(bytes) ? "pdf" : null) : originalType(bytes);
		if (!ext || (!pdf && file.type !== `image/${ext === "jpg" ? "jpeg" : ext}`))
			return new Response(null, { status: 422 });
		const base =
			(file.name.split(/[\\/]/).pop() ?? "")
				.replace(/\.[^.]+$/, "")
				.replace(/[^\p{L}\p{N}._ -]/gu, "_")
				.slice(0, 110) || "file";
		originals.push({
			bytes,
			mime: file.type,
			display: `${base}.${ext}`,
			name: `${crypto.randomUUID().replaceAll("-", "")}.${ext}`,
		});
	}
	const blobs = mediaStore(ctx);
	const written: string[] = [];
	try {
		for (const { bytes, name } of originals) {
			await blobs.put(`${prefix}${name}`, bytes);
			written.push(`${prefix}${name}`);
		}
		const unit = attachment
			? originals.map(({ name, display, bytes, mime }) =>
					statement(
						"INSERT INTO item_attachments(item_id,file,name,mime,size,created_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)",
						[id, name, display, mime, bytes.length],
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
				];
		if (attachment) {
			const history = new ActivityLogger(
				() => ctx.actor?.username || null,
				clockFrom(ctx.config.appClock).stamp(),
			);
			for (const { display } of originals)
				history.queue(unit, {
					itemId: id,
					itemName: String(item.name),
					action: "attachment",
					details: { change: "added", file: display },
				});
		}
		await db.batch([
			guard(`(SELECT COUNT(*) FROM ${table} WHERE item_id=?) + ? > ?`, [id, files.length, limit]),
			...unit,
		]);
	} catch (error) {
		await Promise.all(written.map((key) => blobs.delete(key)));
		if (isGuardFailure(error)) return overLimit(400);
		throw error;
	}
	if (!attachment) {
		const [row] = await db.all(statement("SELECT COUNT(*) AS n FROM item_photos WHERE item_id=?", [id]));
		const count = Number(row?.n);
		return wantsJson(ctx)
			? Response.json({ ok: true, added: files.length, count })
			: new Response(null, { status: 303, headers: { Location: `/item/${id}?p=${count - 1}#photos` } });
	}
	return new Response(null, {
		status: 303,
		headers: { Location: `/item/${id}#attachments` },
	});
};

export const photoAdd = (ctx: Ctx) => add(ctx, false);
export const attachmentAdd = (ctx: Ctx) => add(ctx, true);

export const photoRemove = async (ctx: Ctx): Promise<Response> => {
	const [, , item, , pid] = ctx.path.split("/");
	const db = ctx.session.sql;
	const params = [Number(item), Number(pid)];
	const [photo] = await db.all(statement("SELECT file FROM item_photos WHERE item_id=? AND id=?", params));
	if (!photo || !validPhotoName(photo.file)) return new Response(null, { status: 404 });
	await db.batch([
		statement("DELETE FROM item_photos WHERE item_id=? AND id=?", params),
		statement(
			"WITH ordered AS MATERIALIZED (SELECT id, ROW_NUMBER() OVER (ORDER BY position,id)-1 AS n FROM item_photos WHERE item_id=?) UPDATE item_photos SET position=(SELECT n FROM ordered WHERE ordered.id=item_photos.id) WHERE item_id=?",
			[Number(item), Number(item)],
		),
		statement(
			"UPDATE items SET image=(SELECT file FROM item_photos WHERE item_id=? ORDER BY position,id LIMIT 1),updated_at=CURRENT_TIMESTAMP WHERE id=?",
			[Number(item), Number(item)],
		),
	]);
	const refs = await db.all(
		statement(
			"SELECT id FROM item_photos WHERE file=? UNION ALL SELECT id FROM items WHERE image=? UNION ALL SELECT 1 FROM undo_tokens WHERE files LIKE ? OR payload LIKE ? LIMIT 1",
			[photo.file, photo.file, `%${photo.file}%`, `%${photo.file}%`],
		),
	);
	if (!refs.length) {
		const blobs = mediaStore(ctx);
		await Promise.all(
			[`images/${photo.file}`, `thumbs/${photo.file}`, `originals/map/${photo.file.slice(0, 32)}`].map(
				(key) => blobs.delete(key),
			),
		);
	}
	return new Response(null, { status: 303, headers: { Location: `/item/${item}` } });
};
