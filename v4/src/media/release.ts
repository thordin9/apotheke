import { validOriginalName, validPhotoName } from "../backup/dump";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import type { Blobs } from "../platform/blobs";
import { mediaStore } from "./serve";
export async function releaseUnused(ctx: Ctx, name: string) {
	if (!validPhotoName(name)) return;
	const db = ctx.session.sql;
	const refs = await db.all(
		statement(
			"SELECT id FROM item_photos WHERE file=? UNION ALL SELECT id FROM items WHERE image=? UNION ALL SELECT 1 FROM undo_tokens WHERE files LIKE ? OR payload LIKE ? LIMIT 1",
			[name, name, `%${name}%`, `%${name}%`],
		),
	);
	if (!refs.length) {
		await deletePhotoObjects(mediaStore(ctx), name);
	}
}

// A newly uploaded photo owns a private original whose name starts with its
// random stem. Older imports may share an original, so retain those objects.
export async function deletePhotoObjects(blobs: Blobs, name: string) {
	if (!validPhotoName(name)) return;
	const stem = name.slice(0, 32);
	const map = "originals/map/" + stem;
	const pointer = await blobs.get(map);
	const keys = ["images/" + name, "thumbs/" + name, map];
	if (pointer) {
		const original = new TextDecoder().decode(pointer).trim();
		if (validOriginalName(original) && original.startsWith(stem)) keys.push("originals/" + original);
	}
	await Promise.all(keys.map((key) => blobs.delete(key)));
}
