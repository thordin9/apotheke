import { decode, encode } from "fast-png";
import { ActivityLogger } from "../activity/logger";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { validOriginalName, validPhotoName } from "../backup/dump";
import { jpegSize } from "../backup/restore-media";
import { settingsFor, shellFor } from "../catalog/item-page";
import { refused, wantsJson } from "../catalog/item-save-page";
import { viewerOf } from "../control-panel/sections";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Row, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { simpleHeader } from "../html/menu";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { releaseUnused } from "./release";
import { render } from "./render";
import { mediaStore } from "./serve";

const history = (ctx: Ctx) =>
	new ActivityLogger(() => ctx.actor?.username || null, clockFrom(ctx.config.appClock).stamp());
async function gallery(ctx: Ctx) {
	const id = Number(ctx.path.split("/")[2]);
	const [item] = await ctx.session.sql.all(statement("SELECT name FROM items WHERE id=?", [id]));
	if (!item) throw new UserError("Item not found.", 404);
	const photos = await ctx.session.sql.all(
		statement("SELECT id,file,version FROM item_photos WHERE item_id=? ORDER BY position,id", [id]),
	);
	const index = photos.findIndex((p) => Number(p.id) === Number(ctx.path.split("/")[4]));
	return { id, name: String(item.name), photos, index };
}
export function ordered(photos: Row[], ids: number[]) {
	const byId = new Map(photos.map((p) => [Number(p.id), p]));
	if (
		!ids.length ||
		ids.length !== photos.length ||
		new Set(ids).size !== ids.length ||
		ids.some((i) => !byId.has(i))
	)
		throw new UserError("That is not the list of this item’s photos.", 422);
	return ids.map((i) => byId.get(i) as Row);
}
export async function photoAction(ctx: Ctx) {
	try {
		const { id, name, photos, index } = await gallery(ctx);
		const action = ctx.path.split("/").pop();
		let next = photos.slice(),
			at = 0;
		const current = photos[index];
		if (action === "order") {
			const ids = [...ctx.post.keys()]
				.filter((k) => /^ids(?:\[\d*\])?$/.test(k))
				.flatMap((k) => ctx.post.all(k))
				.flatMap((v) => v.split(","))
				.map(Number);
			next = ordered(photos, ids);
		} else {
			if (!current || !validPhotoName(current.file)) return refused(ctx, 404, "Photo not found.");
			next.splice(index, 1);
			if (action !== "delete") {
				at =
					action === "left"
						? Math.max(0, index - 1)
						: action === "right"
							? Math.min(index + 1, next.length)
							: 0;
				next.splice(at, 0, current);
			}
		}
		const log = history(ctx);
		const steps = [
			guard(
				"(SELECT json_group_array(json_array(id,file)) FROM (SELECT id,file FROM item_photos WHERE item_id=? ORDER BY position,id))<>?",
				[id, JSON.stringify(photos.map((p) => [p.id, p.file]))],
			),
		];
		if (action === "delete")
			steps.push(statement("DELETE FROM item_photos WHERE item_id=? AND id=?", [id, current?.id]));
		for (const [i, p] of next.entries()) {
			steps.push(statement("UPDATE item_photos SET position=? WHERE item_id=? AND id=?", [i, id, p.id]));
		}
		steps.push(
			statement("UPDATE items SET image=?,updated_at=? WHERE id=?", [next[0]?.file ?? null, log.now, id]),
		);
		log.queue(steps, {
			itemId: id,
			itemName: name,
			action: "photo",
			details: {
				change: action === "delete" ? "removed" : next[0]?.id !== photos[0]?.id ? "cover" : "reordered",
				count: next.length,
			},
		});
		await runUnit(ctx.session.sql, steps);
		if (action === "delete") await releaseUnused(ctx, String(current?.file));
		if (wantsJson(ctx))
			return Response.json(action === "order" ? { ok: true } : { ok: true, index: at, count: next.length });
		return redirectTo(ctx, `/item/${id}?p=${at}#photos`);
	} catch (error) {
		if (error instanceof UserError) return refused(ctx, error.status, error.message);
		if (error instanceof GuardFailed) return refused(ctx, 409, "Photos changed. Reload and try again.");
		throw error;
	}
}

export function crop(post: ReadonlyMap<string, string>, width: number, height: number) {
	const rotate = Number(post.get("rotate") ?? 0);
	if (rotate !== 0 && rotate !== 90 && rotate !== 180 && rotate !== 270)
		throw new UserError("Rotate in steps of 90°.", 422);
	const pct = (k: string, d: number) => Number(post.get("crop_" + k) ?? d) / 100;
	const x = pct("x", 0),
		y = pct("y", 0),
		w = pct("w", 100),
		h = pct("h", 100);
	if ([x, y, w, h].some((v) => !Number.isFinite(v) || v < 0 || v > 1) || x + w > 1.0001 || y + h > 1.0001)
		throw new UserError("The crop area is outside the photo.", 422);
	if (w < 0.02 || h < 0.02) throw new UserError("The crop area is too small.", 422);
	if (!rotate && x <= 0.0001 && y <= 0.0001 && w >= 0.9999 && h >= 0.9999)
		throw new UserError("Nothing to change: rotate or crop the photo first.", 422);
	const [a, b] = rotate % 180 ? [height, width] : [width, height];
	const left = Math.round(a * x),
		top = Math.round(b * y);
	return {
		rotate: rotate as 0 | 90 | 180 | 270,
		trim: {
			left,
			top,
			width: Math.max(1, Math.min(a - left, Math.round(a * w))),
			height: Math.max(1, Math.min(b - top, Math.round(b * h))),
		},
	};
}

export async function photoEdit(ctx: Ctx) {
	try {
		const { id, name, photos, index } = await gallery(ctx);
		const photo = photos[index];
		if (!photo || !validPhotoName(photo.file)) return refused(ctx, 404, "Photo not found.");
		const store = mediaStore(ctx),
			old = photo.file;
		const data = await store.get("images/" + old);
		const bytes = new Uint8Array(data ?? new ArrayBuffer(0));
		const dims = jpegSize(bytes);
		if (!dims) return refused(ctx, 422, "Could not read that photo.");
		await ctx.session.ensureToken();
		const shell = shellFor(ctx);
		const form = (error = "", status = 200) =>
			html(
				pageStart(shell, "Edit photo · " + name, "page-photo-edit") +
					simpleHeader(shell, "Edit photo", `/item/${id}#photos`, viewerOf(ctx)) +
					editor(
						id,
						Number(photo.id),
						old,
						name,
						index,
						photos.length,
						dims.width,
						dims.height,
						shell.csrf,
						error,
					) +
					pageEnd(shell),
				status,
			);
		if (ctx.method !== "POST") return form();
		const stem = crypto.randomUUID().replaceAll("-", ""),
			file = stem + ".jpg";
		const log = history(ctx);
		try {
			const { rotate, trim } = crop(ctx.post, dims.width, dims.height);
			const settings = await (await settingsFor(ctx)).values();
			const rotated = rotate ? await render(bytes, { rotate }, { format: "image/png" }) : bytes;
			let full = await render(
				rotated,
				{ trim },
				{ format: "image/jpeg", quality: Number(settings.jpeg_quality) },
			);
			let size = jpegSize(full);
			// Some image bindings support rotation and resize but ignore trim. Verify the
			// result before storing, and crop a bounded, decoded PNG in that case.
			if (
				size &&
				(size.width !== trim.width || size.height !== trim.height) &&
				dims.width * dims.height <= 6000000
			) {
				const png = decode(rotate ? rotated : await render(bytes, {}, { format: "image/png" }));
				const { left, top, width, height } = trim;
				if (png.depth !== 8 || left + width > png.width || top + height > png.height)
					throw new UserError("The crop could not be applied.", 422);
				const stride = width * png.channels;
				const pixels = new Uint8Array(stride * height);
				for (let y = 0; y < height; y++) {
					const start = ((y + top) * png.width + left) * png.channels;
					pixels.set(png.data.subarray(start, start + stride), y * stride);
				}
				full = await render(
					encode({ width, height, channels: png.channels, data: pixels }),
					{},
					{ format: "image/jpeg", quality: Number(settings.jpeg_quality) },
				);
				size = jpegSize(full);
			}
			if (!size || size.width !== trim.width || size.height !== trim.height)
				throw new UserError("The crop could not be applied.", 422);
			const max = Number(settings.image_thumb_max);
			const thumb = await render(
				full,
				{ fit: "scale-down", width: max, height: max },
				{ format: "image/jpeg", quality: Number(settings.jpeg_quality) },
			);
			const pointer = await store.get("originals/map/" + old.slice(0, 32));
			if (pointer) {
				const key = new TextDecoder().decode(pointer).trim();
				const original = validOriginalName(key) ? await store.get("originals/" + key) : null;
				if (!original) throw new UserError("Original unavailable.", 422);
				const copy = stem + key.slice(32);
				await store.put("originals/map/" + stem, copy);
				await store.put("originals/" + copy, original);
			}
			await store.put("images/" + file, full);
			await store.put("thumbs/" + file, thumb);
			const steps = [
				guard("NOT EXISTS(SELECT 1 FROM item_photos WHERE id=? AND item_id=? AND file=? AND version=?)", [
					photo.id,
					id,
					old,
					photo.version,
				]),
				statement("UPDATE item_photos SET file=?,version=version+1,edited_at=? WHERE id=? AND item_id=?", [
					file,
					log.now,
					photo.id,
					id,
				]),
				statement("UPDATE items SET image=CASE WHEN image=? THEN ? ELSE image END,updated_at=? WHERE id=?", [
					old,
					file,
					log.now,
					id,
				]),
			];
			log.queue(steps, {
				itemId: id,
				itemName: name,
				action: "photo",
				details: { change: "edited", ...(rotate ? { rotate } : {}), size: `${size.width}×${size.height}` },
			});
			await runUnit(ctx.session.sql, steps);
		} catch (error) {
			await releaseUnused(ctx, file);
			if (error instanceof GuardFailed) return refused(ctx, 409, "Photo changed. Reload and try again.");
			if (error instanceof UserError && !wantsJson(ctx)) return form(error.message, error.status);
			throw error;
		}
		await releaseUnused(ctx, old);
		return wantsJson(ctx)
			? Response.json({ ok: true, id: photo.id, file, version: Number(photo.version) + 1 })
			: redirectTo(ctx, `/item/${id}?p=${index}&edited=1#photos`);
	} catch (error) {
		if (error instanceof UserError) return refused(ctx, error.status, error.message);
		throw error;
	}
}

function editor(
	id: number,
	pid: number,
	file: string,
	name: string,
	index: number,
	count: number,
	w: number,
	h: number,
	csrf: string,
	error: string,
) {
	return `
<main class="wrap narrow pe">
  <p class="hint">${e(name)} · photo ${index + 1} of ${count}${index === 0 ? " (cover)" : ""} · ${w}×${h} px. Drag on the photo to crop; drag the corners to resize.</p>
  ${error ? `<div class="err" role="alert" id="pe-err">${e(error)}</div>` : ""}
  <div class="pe-stage" id="pe-stage" data-src="${"/media/full/" + e(file)}" data-w="${w}" data-h="${h}">
    <canvas id="pe-canvas" tabindex="0" aria-label="Photo with the crop area. Arrow keys move it, Shift + arrow keys resize it."></canvas>
    <img class="pe-fallback" id="pe-img" src="${"/media/full/" + e(file)}" alt="The photo">
  </div>
  <form method="post" action="/item/${id}/photos/${pid}/edit" class="setform" id="pe-form">
    <input type="hidden" name="csrf" value="${e(csrf)}">
    <div class="pe-tools" id="pe-tools" hidden>
      <button type="button" class="btn" id="pe-rl" aria-label="Rotate left">${icon("undo")} Left</button>
      <button type="button" class="btn" id="pe-rr" aria-label="Rotate right">${icon("undo")} Right</button>
      <div class="seg" role="radiogroup" aria-label="Crop shape" id="pe-aspect">
        <button type="button" class="seg-btn on" role="radio" aria-checked="true" data-aspect="0">Free</button>
        <button type="button" class="seg-btn" role="radio" aria-checked="false" data-aspect="1">Square</button>
        <button type="button" class="seg-btn" role="radio" aria-checked="false" data-aspect="1.3333">4:3</button>
      </div>
      <button type="button" class="btn btn-ghost" id="pe-reset">Reset</button>
    </div>
    <details class="pe-manual" id="pe-manual">
      <summary>Exact values</summary>
      <label class="field"><span>Rotate (clockwise)</span><select name="rotate" id="pe-rotate">
        <option value="0">0°</option><option value="90">90°</option><option value="180">180°</option><option value="270">270°</option></select></label>
      <div class="pe-grid">
        <label class="field"><span>Left %</span><input type="number" name="crop_x" id="pe-x" value="0" min="0" max="100" step="0.01" inputmode="decimal" required></label><label class="field"><span>Top %</span><input type="number" name="crop_y" id="pe-y" value="0" min="0" max="100" step="0.01" inputmode="decimal" required></label><label class="field"><span>Width %</span><input type="number" name="crop_w" id="pe-w" value="100" min="0" max="100" step="0.01" inputmode="decimal" required></label><label class="field"><span>Height %</span><input type="number" name="crop_h" id="pe-h" value="100" min="0" max="100" step="0.01" inputmode="decimal" required></label>
      </div>
      <p class="hint">Percent of the rotated photo.</p>
    </details>
    <p class="pe-info" id="pe-info" aria-live="polite"></p>
    <div class="actionbar actionbar-form"><div class="actionbar-in">
      <a class="btn" href="/item/${id}#photos" id="pe-cancel">Cancel</a>
      <button class="btn btn-primary" id="pe-save">${icon("check")} Save</button>
    </div></div>
  </form>
</main>`;
}
