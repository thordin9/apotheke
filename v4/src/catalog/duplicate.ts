import { ActivityLogger } from "../activity/logger";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { validOriginalName, validPhotoName } from "../backup/dump";
import type { Ctx } from "../http/filters";
import { releaseUnused } from "../media/release";
import { mediaStore } from "../media/serve";
import type { Blobs } from "../platform/blobs";
import { clockFrom } from "../platform/clock";
import { settingsFor } from "./item-page";
import { getItem, itemPhotos } from "./item-repo";
import { saveInputOf, saveItem } from "./item-save";
import { refused } from "./item-save-page";

// Original files are immutable and content-addressed. Only their pointers are per photo.
export async function copyPhoto(store: Blobs, source: string, destination: string) {
	if (!validPhotoName(source) || !validPhotoName(destination) || source === destination)
		throw new UserError("Invalid photo name.", 422);
	const full = await store.get(`images/${source}`);
	if (!full) throw new UserError("Photo unavailable.", 422);
	await store.put(`images/${destination}`, full);
	const thumb = await store.get(`thumbs/${source}`);
	if (thumb) await store.put(`thumbs/${destination}`, thumb);
	const pointer = await store.get(`originals/map/${source.slice(0, 32)}`);
	if (pointer) {
		const key = new TextDecoder().decode(pointer).trim();
		if (!validOriginalName(key) || !(await store.head(`originals/${key}`)))
			throw new UserError("Original unavailable.", 422);
		const stem = destination.slice(0, 32);
		if (key.startsWith(source.slice(0, 32))) {
			const original = await store.get("originals/" + key);
			if (!original) throw new UserError("Original unavailable.", 422);
			const copy = stem + key.slice(32);
			await store.put("originals/map/" + stem, copy);
			await store.put("originals/" + copy, original);
		} else await store.put("originals/map/" + stem, key);
	}
}

export async function duplicate(ctx: Ctx): Promise<Response> {
	const id = Number(ctx.path.split("/")[2]);
	const sql = ctx.session.sql;
	const item = await getItem(sql, id);
	if (!item) return refused(ctx, 404, "Item not found.");
	const files: string[] = [];
	try {
		if (ctx.post.get("photos") === "1") {
			const photos = await itemPhotos(sql, id);
			const limit = Number((await (await settingsFor(ctx)).values()).max_photos);
			if (photos.length > limit) return refused(ctx, 422, `An item can have at most ${limit} photos.`);
			const store = mediaStore(ctx);
			for (const photo of photos) {
				const key = crypto.randomUUID().replaceAll("-", "") + ".jpg";
				files.push(key);
				await copyPhoto(store, photo.file, key);
			}
		}
		const now = clockFrom(ctx.config.appClock).stamp();
		const result = await saveItem({
			sql,
			existing: null,
			removeImage: false,
			input: {
				...saveInputOf(item),
				name: [...item.name].slice(0, 193).join("") + " (copy)",
				copied_from: item.name,
			},
			names: { location: item.location, category: item.category },
			...(files[0] ? { newImage: files[0], additionalImages: files.slice(1) } : {}),
			now,
			history: new ActivityLogger(() => ctx.actor?.username || null, now),
		});
		return redirectTo(ctx, `/item/${result.id}/edit?copied=1`);
	} catch (error) {
		// An ambiguous D1 response can follow a committed batch. Recheck references first.
		for (const file of files) await releaseUnused(ctx, file);
		if (error instanceof UserError) return refused(ctx, error.status, error.message);
		throw error;
	}
}
