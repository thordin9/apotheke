// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `POST /save` (plan §5 S2.2e-3, D460): `modules/Catalog/Controllers/ItemController.php::save()`
// `:97-248` — the one route row `routes.generated.ts:183`, `permission: "create"` (v3's own table,
// not `edit`), `filters: 0`. `:184` (`delete`) and `:185` (`undo`) stay 501.
//
// The order below is v3's, and three parts of it are load-bearing:
//
//   * `id > 0` with a missing item THROWS a `UserError` (`:102-104`), so the exception handler's JSON
//     arm IS reachable on this route — unlike `show()`, which RETURNS its 404 (D446). The capture has
//     both arms of this one.
//   * the early checks run BEFORE any write, and their refusal re-renders the form with the values
//     that were posted (`:157-201`): the name, the four `ItemInput::limit()` fields, the quantity,
//     the money, the two dates, the low-stock level, the "type a name for the new …" and the two
//     "no longer exists" checks. It answers 422 — with `no-store, no-cache, must-revalidate`,
//     because legacy's form page does not call `no_store()` (`:236-238`).
//   * the hosted refusal (`:206-209`) is decided from the DRIVER (`hosted()`), before anything is
//     written, and names every kind the form typed in, joined by " and ".
//
// Supported JPEG originals are staged before the item/cover metadata batch.
// `after=another` sends the reader back to a fresh form carrying the picks it just made
// (`/new?loc=…&cat=…&saved=…`, nulls filtered), and an ordinary create answers `/?saved=<id>`.

import { ActivityLogger } from "../activity/logger";
import { type Actor, refusal } from "../auth/permission";
import { REDIRECT_CACHE_CONTROL, redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { Calendar } from "../catalog/calendar";
import {
	barcode as barcodeOf,
	expiryDate,
	limit,
	minQty,
	money,
	phpInt,
	purchaseDate,
} from "../catalog/item-input";
import { itemViewFor, settingsFor, shellFor } from "../catalog/item-page";
import { getItem, type ItemFull, itemPhotos } from "../catalog/item-repo";
import { hosted, hostedRefusal, type InlineEntry, type SaveInput, saveItem } from "../catalog/item-save";
import type { ItemFormVals } from "../catalog/item-view";
import { newRef } from "../db/ref";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import type { FormPost } from "../http/form";
import { html } from "../http/problem";
import { tagsOf } from "../import-export/imports";
import { originalType } from "../media/original";
import { releaseUnused } from "../media/release";
import { mediaStore } from "../media/serve";
import { clockFrom } from "../platform/clock";
import { cleanLine } from "../platform/text";
import { KINDS, all as taxonomyAll, get as taxonomyGet } from "../taxonomy/repo";
import { inUse } from "../taxonomy/tags";
import { UndoTokens } from "../undo/tokens";

/**
 * `str()`: a posted field as legacy's `(string)` cast reads it; a list reads as `"Array"`. A field
 * posted with bracket syntax IS a list to PHP even when it carries one value (D464).
 */
export const str = (post: FormPost, name: string): string => {
	const all = post.all(name);
	return all.length > 1 || post.bracketed().includes(name) ? "Array" : (all[0] ?? "");
};

/** The same for a field that may be absent: `null` when the form did not send it at all. */
const orNull = (post: FormPost, name: string): string | null => {
	const all = post.all(name);
	if (all.length === 0) {
		return null;
	}
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/**
 * `(int)$post[…]`: an array is 1 when it has members, 0 when it is empty — and `id[]=5` is a
 * one-member array to PHP, which is what makes `POST /save` need `edit` there (D464).
 */
export const intPost = (post: FormPost, name: string): number => {
	const all = post.all(name);
	if (all.length > 1 || post.bracketed().includes(name)) {
		return 1;
	}
	const parsed = Number.parseInt(all[0] ?? "", 10);
	return Number.isNaN(parsed) ? 0 : parsed;
};

/** `array_key_exists($col, $post)`: the form sent the field, whatever its value. */
const sent = (post: FormPost, name: string): boolean => post.all(name).length > 0;

/** `WantsJson::check()` `:10-14`. */
export const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** `ctype_digit($v)`: ASCII digits only, and not the empty string. */
const ctypeDigit = (value: string): boolean => /^[0-9]+$/.test(value);

/** PHP `trim()`'s default characterlist, as code points (a control character in a regex is a lint error). */
const phpTrim = (text: string): string => {
	const edge = (code: number): boolean =>
		code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x00 || code === 0x0b;
	let start = 0;
	let end = text.length;
	while (start < end && edge(text.charCodeAt(start))) {
		start += 1;
	}
	while (end > start && edge(text.charCodeAt(end - 1))) {
		end -= 1;
	}
	return text.slice(start, end);
};

/** `mb_substr($s, 0, $max)`: code points, not UTF-16 units. */
const cut = (text: string, max: number): string => [...text].slice(0, max).join("");

/** The exception handler's page for a thrown `UserError` (v3's `Handler::render()`). */
export const refusedPage = (ctx: Ctx, status: number, message: string): Response =>
	html(errorPage(shellFor(ctx), message), status, { "Cache-Control": REDIRECT_CACHE_CONTROL });

/** The same refusal for a client that wants JSON: `{ok:false,error}`, no-store. */
export const refusedJson = (status: number, message: string): Response =>
	new Response(JSON.stringify({ ok: false, error: message }), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});

export const refused = (ctx: Ctx, status: number, message: string): Response =>
	wantsJson(ctx) ? refusedJson(status, message) : refusedPage(ctx, status, message);

/** `(new DateTimeImmutable($today))->modify('+1 day')`: the day after, for `purchaseDate()`. */
const tomorrowOf = (today: string): string => {
	const [y, m, d] = today.split("-").map(Number) as [number, number, number];
	const at = new Date(Date.UTC(y, m - 1, d) + 86_400_000);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
};

/** `ItemController::save()` `:97-248`. */
export const itemSave = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const sql = ctx.session.sql;
	const post = ctx.post;
	const id = intPost(post, "id");
	const existing: ItemFull | null = id > 0 ? await getItem(sql, id) : null;
	if (id > 0 && existing === null) {
		// `:102-104`: THROWN, so the JSON arm is reachable here (D446's other direction).
		return refused(ctx, 404, "Item not found.");
	}

	// `:105`: `filter_var($post['quantity'] ?? 1, FILTER_VALIDATE_INT, ['min_range' => 0, 'max_range' => 1000000])`.
	const rawQty = orNull(post, "quantity");
	const qty = rawQty === null ? 1 : phpInt(rawQty, 0, 1_000_000);
	const notes = phpTrim(str(post, "notes").split("\r\n").join("\n"));
	const long: Array<[string, string, number]> = [
		["Name", cleanLine(str(post, "name"), Number.MAX_SAFE_INTEGER), 200],
		["Notes", notes, 5000],
		["Tags", str(post, "tags"), 2000],
		["Serial number", cleanLine(str(post, "serial"), Number.MAX_SAFE_INTEGER), 100],
	];
	const vals: ItemFormVals = {
		name: cleanLine(str(post, "name"), 200),
		quantity: qty === false ? 1 : qty,
		notes: cut(notes, 5000),
		tags: cut(str(post, "tags"), 2000),
		value: cleanLine(str(post, "value"), 32),
		purchase_date: cleanLine(str(post, "purchase_date"), 10),
		expires_on: cleanLine(str(post, "expires_on"), 10),
		serial: cleanLine(str(post, "serial"), 100),
		barcode: barcodeOf(str(post, "barcode")),
		min_qty: cleanLine(str(post, "min_qty"), 12),
		location_id: null,
		category_id: null,
		new_location: "",
		new_category: "",
	};
	const raw: Record<string, string> = {};
	for (const kind of KINDS) {
		const col = kind === "location" ? "location_id" : "category_id";
		raw[kind] = str(post, col);
		vals[col] = ctypeDigit(raw[kind] ?? "") ? Number(raw[kind]) : null;
		const typed = cleanLine(str(post, `new_${kind}`), 120);
		vals[`new_${kind}`] = typed === "" ? cleanLine(str(post, `new_${kind}_ns`), 120) : typed;
	}

	// `:142-147`: moving an existing item, or adding a location on the way, needs "move".
	const moves =
		existing !== null &&
		((sent(post, "location_id") && vals.location_id !== existing.location_id) ||
			(vals.new_location ?? "") !== "");
	if (moves) {
		const verdict = refusal(ctx.actor, "move");
		if (verdict !== null) {
			return refused(ctx, 403, verdict);
		}
	}

	const values = await (await settingsFor(ctx)).values();
	const seconds = Number(values["undo_seconds"] ?? 30);
	const clock = clockFrom(ctx.config.appClock);
	const calendar = new Calendar(
		clock.now(),
		String(values["timezone"] ?? "UTC"),
		Number(values["expiry_soon_days"] ?? 30),
	);
	const now = clock.stamp();
	const undo = new UndoTokens(sql, seconds, now);
	const before = existing === null ? [] : await undo.snapshot([existing.id]);

	let savedId: number | UserError | null = null;
	let entries: Readonly<{ location: number | null; category: number | null }> = {
		location: null,
		category: null,
	};
	let input: SaveInput | null = null;
	try {
		if (vals.name === "") {
			throw new UserError("Please give the item a name.", 422);
		}
		for (const [label, value, max] of long) {
			limit(label, value, max);
		}
		if (qty === false) {
			throw new UserError("Quantity must be a whole number between 0 and 1,000,000.", 422);
		}
		input = {
			name: vals.name,
			location_id: vals.location_id as number | null,
			category_id: vals.category_id as number | null,
			quantity: Number(vals.quantity),
			notes: String(vals.notes ?? ""),
			tags: tagsOf(vals.tags ?? ""),
			value_cents: money(vals.value ?? ""),
			purchase_date: purchaseDate(vals.purchase_date ?? "", tomorrowOf(calendar.today())),
			expires_on: expiryDate(vals.expires_on ?? ""),
			serial: vals.serial ?? "",
			barcode: vals.barcode ?? "",
			min_qty: minQty(vals.min_qty ?? ""),
		};
		for (const kind of KINDS) {
			const one = kind === "location" ? "location" : "category";
			const col = kind === "location" ? "location_id" : "category_id";
			if ((vals[`new_${kind}`] ?? "") === "" && raw[kind] === "__new") {
				throw new UserError(`Type a name for the new ${one}.`, 422);
			}
			const chosen = vals[col] as number | null;
			if (chosen !== null && (await taxonomyGet(sql, kind, chosen)) === null) {
				throw new UserError(`That ${one} no longer exists. Please pick another.`, 422);
			}
		}
	} catch (thrown) {
		if (!(thrown instanceof UserError)) {
			throw thrown;
		}
		savedId = thrown;
	}

	if (savedId === null && input !== null) {
		// `:206-209`: the hosted catalog runs one unit per step, so an entry and the item cannot be
		// one — the reader adds the entry first. Nothing is written, and every kind is named.
		const typed = KINDS.filter((kind) => (vals[`new_${kind}`] ?? "") !== "");
		const inlineRefusal = hosted(sql) ? hostedRefusal(typed) : null;
		if (inlineRefusal !== null) {
			savedId = inlineRefusal;
		} else {
			const inline: InlineEntry[] = typed.map((kind) => ({
				kind,
				name: String(vals[`new_${kind}`] ?? ""),
				ref: newRef(),
			}));
			const names = {
				location:
					input.location_id === null
						? ""
						: ((await taxonomyGet(sql, "location", input.location_id))?.name ?? ""),
				category:
					input.category_id === null
						? ""
						: ((await taxonomyGet(sql, "category", input.category_id))?.name ?? ""),
			};
			const actor: Actor | null = ctx.actor;
			const history = new ActivityLogger(
				() => (actor === null || actor.username === "" ? null : actor.username),
				now,
			);
			const file = [ctx.files.get("photo"), ctx.files.get("photo2")].find((f) => f && (f.name || f.size));
			const removeImage = str(post, "remove_image") !== "";
			let newImage: string | undefined;
			try {
				if (file) {
					if (file.type !== "image/jpeg")
						return refused(ctx, 415, "Unsupported image. Please use a valid JPEG photo.");
					const maxMb = ctx.config.hosted
						? Math.min(ctx.config.maxUploadMb, Number(values.max_upload_mb))
						: ctx.config.maxUploadMb;
					if (file.size > maxMb * 1048576) return refused(ctx, 413, "The file exceeds the upload limit.");
					const bytes = new Uint8Array(await file.arrayBuffer());
					if (originalType(bytes) !== "jpg")
						return refused(ctx, 422, "Unsupported image. Please use a valid JPEG photo.");
					newImage = crypto.randomUUID().replaceAll("-", "") + ".jpg";
					await mediaStore(ctx).put(`images/${newImage}`, bytes);
				}
				const result = await saveItem({
					sql,
					existing,
					input,
					...(newImage ? { newImage } : {}),
					removeImage,
					now,
					history,
					inline,
					photos: existing === null ? [] : await itemPhotos(sql, existing.id),
					names,
				});
				savedId = result.id;
				entries = result.entries;
			} catch (thrown) {
				if (newImage) await releaseUnused(ctx, newImage);
				if (!(thrown instanceof UserError)) {
					throw thrown;
				}
				savedId = thrown;
			}
			if (typeof savedId === "number" && existing?.image && (newImage || removeImage))
				await releaseUnused(ctx, existing.image);
		}
	}

	if (savedId instanceof UserError) {
		if (wantsJson(ctx)) {
			return refusedJson(savedId.status, savedId.message);
		}
		// `:236-238`: legacy's form page does not call no_store(), so PHP's session header stays.
		const view = itemViewFor(ctx, values, calendar);
		return html(
			view.form(
				existing,
				vals,
				await taxonomyAll(sql, "location"),
				await taxonomyAll(sql, "category"),
				await inUse(sql),
				null,
				savedId.message,
			),
			422,
			{ "Cache-Control": "no-store, no-cache, must-revalidate" },
		);
	}

	// `:239-250`: an edit's token only when the save actually changed something of the item's own
	// (the star moves neither `updated_at` nor anything else here).
	let token: string | null = null;
	if (existing !== null && before.length > 0) {
		const strip = (snap: readonly { row: Record<string, unknown>; tags: string[] }[]): string =>
			JSON.stringify(
				snap.map((entry) => {
					const row: Record<string, unknown> = {};
					for (const [key, value] of Object.entries(entry.row)) {
						if (key !== "updated_at" && key !== "search" && key !== "image") {
							row[key] = value;
						}
					}
					return [row, entry.tags];
				}),
			);
		const after = await undo.snapshot([existing.id]);
		if (after.length > 0 && strip(after) !== strip(before)) {
			token = await undo.create("edit", `Saved “${vals.name}”`, before);
		}
	}

	const after = str(post, "after");
	if (after === "another") {
		const query = [
			["loc", entries.location ?? input?.location_id ?? null],
			["cat", entries.category ?? input?.category_id ?? null],
			["saved", savedId],
		]
			.filter(([, value]) => value !== null)
			.map(([key, value]) => `${key}=${value}`)
			.join("&");
		return redirectTo(ctx, `/new?${query}`);
	}

	return redirectTo(
		ctx,
		existing === null ? `/?saved=${savedId}` : `/item/${savedId}${token === null ? "" : `?undo=${token}`}`,
	);
};
