// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The item write (plan §5 S2.2e-3, D460): `modules/Catalog/Items/ItemRepository.php` — `save()`
// `:127-132` over `saveRef()` `:141-255`, with `atomically()` `:267-283`, `inUnit()` `:293-296`,
// `hosted()` `:299-302`, `input()` `:364-369` and `short()` `:371-374` — over `taxonomy/tags.ts`
// (`TagRepository::set()`) and `activity/logger.ts` (`ItemHistory::queue()`).
//
// One save is ONE batch here, which is what v3 gets from its unit of work: the item row, its tags, its
// history, and — when the form typed a new location or category — that entry along with it. v3
// expresses the last part as a nested transaction (`atomically()` around `$tax->create()` and
// `$repo->save()`); v4's `Sql.batch()` is already the whole transaction, so `atomically()` and
// `inUnit()` have no subject and the entry's steps are composed into the same batch
// (`taxonomy/repo.ts:createSteps()`, `db/ref.ts`). That is why `saveRef()`'s `int|Ref` return has no
// v4 equivalent: nothing outside a batch needs the id, and inside one the ref is the id.
//
// Four things are v3's and are not stylistic:
//
//   * `updated_at` is the clock's stamp and moves on every save, while the STAR does not touch it
//     (`items.updated_at` is what the list sorts by).
//   * the history rows are decided by comparing the stored item with the incoming one — `changes` for
//     a changed field, `moved` for a location, `quantity` for a count, `photo` for a cover — and each
//     row is written in the same batch, so a rolled-back save takes its history with it.
//   * the item's `search` blob is `fold(name \n notes \n serial \n barcode \n tags…)`, which is what
//     `SearchIndex` matches on, and `sort_key` is `natKey(name)`.
//   * a refusal is a guard, not a read-back: `Item not found.` at 404 when the item vanished between
//     the handler's read and this batch (v3's `uow->assert` `:191-192`).
//
// What is NOT here, named rather than hidden:
//
//   * D591 enforces installation counts on the D1 tables, including composed import batches.
//   * `ReadCache`: `get()` is one read per call (S2.2e-1's named divergence), and v3's `$old` read
//     inside the unit is a read before the batch here — the same class as D430's rule.

import type { ActivityLogger } from "../activity/logger";
import { UserError } from "../auth/users";
import { D1Sql } from "../db/d1";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { natKey } from "../db/natural-key";
import { claimInsert, dropRefs, newRef, REF_ID, type Ref, requireRef } from "../db/ref";
import { type Sql, type Statement, statement } from "../db/sql";
import { fold } from "../platform/text";
import { createSteps, type Kind, get as taxonomyGet } from "../taxonomy/repo";
import { set as setTags } from "../taxonomy/tags";
import { barcode as barcodeOf } from "./item-input";
import type { ItemFull, ItemPhoto } from "./item-repo";

/** `saveRef()`'s `$in`, as the controller hands it over (`ItemController::save()` `:100-160`). */
export interface SaveInput {
	readonly name: string;
	readonly location_id: number | null;
	readonly category_id: number | null;
	readonly quantity: number;
	readonly notes: string;
	readonly tags?: readonly string[];
	readonly value_cents?: number | null;
	readonly purchase_date?: string | null;
	readonly expires_on?: string | null;
	readonly serial?: string;
	readonly barcode?: string;
	readonly min_qty?: number | null;
	readonly copied_from?: string | null;
	readonly reason?: string | null;
}

/** A new location or category the form typed, and the ref its id will be known by. */
export interface InlineEntry {
	readonly kind: Kind;
	readonly name: string;
	readonly ref: Ref;
}

export interface SaveOptions {
	readonly sql: Sql;
	/** The stored item when this is an update, `null` when it is a create (`$existing`). */
	readonly existing: ItemFull | null;
	readonly input: SaveInput;
	readonly newImage?: string;
	/** Duplicate keeps the remaining photos in the same creation batch. */
	readonly additionalImages?: readonly string[];
	readonly removeImage: boolean;
	/** The clock's stamp, `gmdate('Y-m-d H:i:s')`. */
	readonly now: string;
	readonly history: ActivityLogger;
	/** The entries the same batch creates (`ItemController::save()` `:196-203`). */
	readonly inline?: readonly InlineEntry[];
	/** The item's photos, read before the batch — only `remove_image` needs them. */
	readonly photos?: readonly ItemPhoto[];
	/** The location and category names the change log prints, read before the batch. */
	readonly names?: Readonly<{ location: string; category: string }>;
	/**
	 * The unit this save joins instead of opening its own (`UndoApply::put()`'s `$uow`): the UPDATE
	 * path appends its steps here and answers without running them, so a restore and the token's
	 * delete are ONE batch. Only the update path can be composed — a create answers ids from
	 * `uow_refs` after its batch, which is why v3's undo never creates an item either.
	 */
	readonly compose?: Statement[];
	/**
	 * A batch the caller is already building, for a CREATE as well as an update: the steps are appended
	 * and nothing is flushed. `compose` above is the update-only shorthand `UndoApply::put()` uses; this
	 * one is the import's (`Imports::hostedLine()` `:549-578`, one unit per CSV line), which needs the
	 * create's steps in ITS batch because the line's marker must be there with them.
	 *
	 * The refs the create claimed are handed back in `refs` and must be dropped by the caller as the
	 * LAST statement of its batch — after every statement that reads them back, the loan included.
	 */
	readonly into?: { readonly steps: Statement[]; readonly refs: Ref[] };
}

/** `hosted()` `:299-302`: this repository is writing to the hosted database (the D1 driver). */
export const hosted = (sql: Sql): boolean => sql instanceof D1Sql;

/**
 * `ItemController::save()` `:206-209`: on the hosted database one unit of work is one SAVE, so a
 * location or category typed into the form cannot be created with the item — the reader adds it
 * first. Every kind the form typed is named, joined by " and ", and nothing is written.
 *
 * A function rather than three lines in the handler because the decision is entirely this: the
 * driver (`hosted()`) and the kinds. `item-save.spec.ts` asserts both halves — a `D1Sql` answers
 * true, the DO driver false — and the sentence for one kind and for two.
 */
export const hostedRefusal = (typed: readonly Kind[]): UserError | null =>
	typed.length === 0
		? null
		: new UserError(
				`On the hosted catalog, add the new ${typed.join(" and ")} first, then choose it for the item.`,
				422,
			);

/** `short()` `:371-374`: the first 199 characters and an ellipsis, for a changed note in the history. */
const short = (text: string): string =>
	[...text].length > 200 ? `${[...text].slice(0, 199).join("")}…` : text;

/** `number_format($c / 100, 2, '.', '')` — the money the change log compares. */
const money = (cents: number | null): string => (cents === null ? "" : (cents / 100).toFixed(2));

/** `input()` `:364-369`: a stored item as `save()` takes it. */
export const saveInputOf = (item: ItemFull): SaveInput => ({
	name: item.name,
	location_id: item.location_id,
	category_id: item.category_id,
	quantity: item.quantity,
	min_qty: item.min_qty,
	notes: item.notes,
	tags: item.tags.map((tag) => tag.name),
	value_cents: item.value_cents,
	purchase_date: item.purchase_date,
	expires_on: item.expires_on,
	serial: item.serial,
	barcode: item.barcode,
});

/** What a save answers: the item's id, and the ids of any entry the same batch created. */
export interface SaveResult {
	/** `0` when the save was composed into a caller's batch: a create's id is not known until it runs. */
	readonly id: number;
	readonly entries: Readonly<{ location: number | null; category: number | null }>;
	/** The ref a composed create's item answers to, for statements later in the same batch. */
	readonly ref?: Ref;
}

/**
 * `saveRef()` `:141-255`: create or update an item in one batch and answer its id.
 *
 * A create's id is not known while the batch is built, so the statements after the insert reach it
 * through a ref (`db/ref.ts`); an update's is the one it was given. The entry ids come back the same
 * way, because v3 rewrites `$vals[$col]` inside its unit and the redirect after it
 * (`after=another`'s `loc`/`cat`) reads them.
 */
export const saveItem = async (options: SaveOptions): Promise<SaveResult> => {
	const { sql, existing, input, now, history } = options;
	const inline = options.inline ?? [];
	const tags = input.tags ?? [];
	const barcode = barcodeOf(input.barcode ?? "");
	const blob = fold([input.name, input.notes, input.serial ?? "", barcode, ...tags].join("\n"));
	const common = {
		name: input.name,
		quantity: input.quantity,
		min_qty: input.min_qty ?? null,
		notes: input.notes,
		value_cents: input.value_cents ?? null,
		purchase_date: input.purchase_date ?? null,
		expires_on: input.expires_on ?? null,
		serial: input.serial ?? "",
		barcode: barcode === "" ? null : barcode,
		search: blob,
		sort_key: natKey(input.name),
	};

	if (existing === null) {
		// --- create: the entry (if any), the item, its tags, its history — one batch ----------------
		const itemRef = newRef();
		const refs = [...inline.map((entry) => entry.ref), itemRef];
		const steps: Statement[] = [];
		for (const entry of inline) {
			steps.push(...createSteps(entry.kind, entry.name, now, entry.ref));
		}
		// The two taxonomy columns: a value, or the id the batch creates.
		const at = inline.find((entry) => entry.kind === "location");
		const by = inline.find((entry) => entry.kind === "category");
		const columns = [
			"name",
			"location_id",
			"category_id",
			"quantity",
			"min_qty",
			"notes",
			"value_cents",
			"purchase_date",
			"expires_on",
			"serial",
			"barcode",
			"search",
			"sort_key",
			"image",
			"created_at",
			"updated_at",
		];
		const params: unknown[] = [];
		const value = (v: unknown): string => {
			params.push(v);
			return "?";
		};
		const entry = (found: InlineEntry | undefined, id: number | null): string => {
			if (found === undefined) {
				return value(id);
			}
			params.push(found.ref.ulid);
			return REF_ID;
		};
		const exprs = [
			value(common.name),
			entry(at, input.location_id),
			entry(by, input.category_id),
			value(common.quantity),
			value(common.min_qty),
			value(common.notes),
			value(common.value_cents),
			value(common.purchase_date),
			value(common.expires_on),
			value(common.serial),
			value(common.barcode),
			value(common.search),
			value(common.sort_key),
			value(options.newImage ?? null),
			value(now),
			value(now),
		];
		steps.push(
			statement(`INSERT INTO items (${columns.join(", ")}) VALUES (${exprs.join(", ")})`, params),
			claimInsert(itemRef),
			requireRef(itemRef),
		);
		if (options.newImage) {
			const files = [options.newImage, ...(options.additionalImages ?? [])];
			for (const [position, file] of files.entries()) {
				steps.push(
					statement(`INSERT INTO item_photos(item_id,file,position,created_at) VALUES(${REF_ID},?,?,?)`, [
						itemRef.ulid,
						file,
						position,
						now,
					]),
				);
			}
		}
		const tagSteps: Statement[] = [];
		await setTags(sql, itemRef, tags, now, tagSteps);
		steps.push(...tagSteps);
		// `$this->history->queue($uow, $ref, …, 'created', array_filter([...]))` `:172-180`.
		const details: Record<string, unknown> = {};
		const locationName = at === undefined ? (options.names?.location ?? "") : at.name;
		const categoryName = by === undefined ? (options.names?.category ?? "") : by.name;
		if (input.location_id !== null || at !== undefined) {
			details.location = locationName;
		}
		if (input.category_id !== null || by !== undefined) {
			details.category = categoryName;
		}
		details.quantity = common.quantity;
		if (common.min_qty !== null) {
			details.min_qty = common.min_qty;
		}
		if (options.newImage) details.photo = true;
		if (tags.length > 0) {
			details.tags = tags;
		}
		if ((input.copied_from ?? null) !== null) {
			details.copied_from = input.copied_from;
		}
		history.queue(steps, {
			itemId: itemRef,
			itemName: input.name,
			action: "created",
			details,
		});
		if (options.into !== undefined) {
			// The caller's batch: no readback (it answers no rows), the refs left for its last
			// statement, and no id until it runs.
			options.into.steps.push(...steps);
			options.into.refs.push(...refs);
			return { id: 0, entries: { location: null, category: null }, ref: itemRef };
		}
		// The refs outlive the batch by one read: a batch answers no rows, and the controller needs
		// the item's id and the entries' ids. They are dropped straight after (one statement, one row
		// each) — nothing else reads `uow_refs`.
		await runUnit(sql, steps);
		const rows = await sql.all(
			statement(
				`SELECT ulid, id FROM uow_refs WHERE ulid IN (${refs.map(() => "?").join(", ")})`,
				refs.map((ref) => ref.ulid),
			),
		);
		const byRef = new Map(rows.map((row) => [String(row.ulid), Number(row.id)]));
		await sql.batch([dropRefs(refs)]);
		const id = byRef.get(itemRef.ulid) ?? 0;
		if (id === 0) {
			throw new UserError("The item could not be saved.", 500);
		}
		const of = (kind: Kind): number | null => {
			const found = inline.find((entry) => entry.kind === kind);
			return found === undefined ? null : (byRef.get(found.ref.ulid) ?? null);
		};
		return { id, entries: { location: of("location"), category: of("category") } };
	}

	// --- update ----------------------------------------------------------------------------------
	const id = existing.id;
	const old = existing;
	const locationOf = async (kind: Kind, value: number | null): Promise<string> =>
		value === null ? "" : ((await taxonomyGet(sql, kind, value))?.name ?? "");
	const changes: Record<string, [string, string]> = {};
	const compare: Array<[string, string, string]> = [
		["name", old.name, input.name],
		["category", old.category, await locationOf("category", input.category_id)],
		["notes", short(old.notes), short(input.notes)],
		["value", money(old.value_cents), money(common.value_cents)],
		["purchase_date", old.purchase_date ?? "", input.purchase_date ?? ""],
		["expires_on", old.expires_on ?? "", input.expires_on ?? ""],
		["serial", old.serial, common.serial],
		["barcode", old.barcode, barcode],
		["tags", old.tags.map((tag) => tag.name).join(", "), tags.join(", ")],
		[
			"min_qty",
			old.min_qty === null ? "" : String(old.min_qty),
			common.min_qty === null ? "" : String(common.min_qty),
		],
	];
	for (const [key, was, now2] of compare) {
		if (was !== now2) {
			changes[key] = [was, now2];
		}
	}
	// `$uow->assert('EXISTS (SELECT 1 FROM items WHERE id = ?)')` `:191-192`: the same guard v3 writes,
	// one statement earlier — the batch aborts when the item is gone (L-1667's concurrent delete).
	const steps: Statement[] = [guard("NOT EXISTS (SELECT 1 FROM items WHERE id = ?)", [id])];
	const reason = input.reason ?? null;
	if (Object.keys(changes).length > 0) {
		history.queue(steps, {
			itemId: id,
			itemName: input.name,
			action: "edited",
			details: reason === null ? { changes } : { changes, reason },
		});
	}
	const moved =
		(input.location_id ?? 0) !== (old.location_id ?? 0) ||
		(input.location_id === null) !== (old.location_id === null);
	if (moved) {
		history.queue(steps, {
			itemId: id,
			itemName: input.name,
			action: "moved",
			details:
				reason === null
					? { from: old.location, to: await locationOf("location", input.location_id) }
					: { from: old.location, to: await locationOf("location", input.location_id), reason },
		});
	}
	if (old.quantity !== input.quantity) {
		history.queue(steps, {
			itemId: id,
			itemName: input.name,
			action: "quantity",
			details: { from: old.quantity, to: input.quantity },
		});
	}
	const cover = options.photos?.[0] ?? null;
	if (options.newImage || (options.removeImage && old.image !== null)) {
		history.queue(steps, {
			itemId: id,
			itemName: input.name,
			action: "photo",
			details: { change: options.newImage ? (old.image ? "replaced" : "added") : "removed" },
		});
	}
	steps.push(
		statement(
			`UPDATE items SET name = ?, location_id = ?, category_id = ?, quantity = ?, min_qty = ?, notes = ?, value_cents = ?,
				purchase_date = ?, expires_on = ?, serial = ?, barcode = ?, search = ?, sort_key = ?, updated_at = ? WHERE id = ?`,
			[
				common.name,
				input.location_id,
				input.category_id,
				common.quantity,
				common.min_qty,
				common.notes,
				common.value_cents,
				common.purchase_date,
				common.expires_on,
				common.serial,
				common.barcode,
				common.search,
				common.sort_key,
				now,
				id,
			],
		),
	);
	await setTags(sql, id, tags, now, steps);
	if (options.newImage) {
		steps.push(guard("(SELECT image FROM items WHERE id=?) IS NOT ?", [id, old.image]));
		if (cover) steps.push(statement("DELETE FROM item_photos WHERE item_id=? AND id=?", [id, cover.id]));
		steps.push(
			statement("INSERT INTO item_photos(item_id,file,position,created_at) VALUES(?,?,0,?)", [
				id,
				options.newImage,
				now,
			]),
			statement("UPDATE items SET image=? WHERE id=?", [options.newImage, id]),
		);
	} else if (options.removeImage) {
		const rest = (options.photos ?? []).filter((photo) => cover === null || photo.id !== cover.id);
		if (cover !== null) {
			steps.push(statement("DELETE FROM item_photos WHERE id = ?", [cover.id]));
		}
		rest.forEach((photo, index) => {
			steps.push(
				statement("UPDATE item_photos SET position = ? WHERE id = ? AND item_id = ?", [index, photo.id, id]),
			);
		});
		steps.push(statement("UPDATE items SET image = ? WHERE id = ?", [rest[0]?.file ?? null, id]));
	}
	if (options.compose !== undefined) {
		options.compose.push(...steps);
		return { id, entries: { location: null, category: null } };
	}
	if (options.into !== undefined) {
		options.into.steps.push(...steps);
		return { id, entries: { location: null, category: null } };
	}
	try {
		await runUnit(sql, steps);
	} catch (error) {
		if (error instanceof GuardFailed) {
			throw new UserError("Item not found.", 404);
		}
		throw error;
	}
	return { id, entries: { location: null, category: null } };
};
