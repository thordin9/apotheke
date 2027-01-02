import { validPhotoName } from "../backup/dump";
import { statement } from "../db/sql";
import type { Ctx } from "../http/filters";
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
		const blobs = mediaStore(ctx);
		await Promise.all(
			[`images/${name}`, `thumbs/${name}`, `originals/map/${name.slice(0, 32)}`].map((key) =>
				blobs.delete(key),
			),
		);
	}
}
