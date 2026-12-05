// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// One item, its photos and its attachments (plan §5 S2.2e-1): `modules/Catalog/Items/ItemRepository.php`
// — `COLS` `:33`, `FROM` `:35`, `get()` `:68` with `read()` `:76-107`, `photos()` `:108-112` and
// `attachments()` `:114-120` — plus `PhotoRepository::list()` `:59-66` (`ORDER BY position, id`, cover
// first). The write half of the repository (`save()` `:127`, `saveRef()` `:141-266`, `delete()`
// `:312-350`) is S2.2e-3/e-4 and is not here.
//
// `get()`'s per-request cache (`ReadCache::remember('items.get.<id>', [items, item_tags, tags,
// locations, categories])`, `:70-74`) has no equivalent in v4: there is no read cache in this runtime
// (`catalog/list-page.ts:13`, `settings-write.ts:15`), so `getItem()` is one read per call. On THIS
// surface that is not observable — `ItemController::show()` reads the item once — and it becomes the
// named divergence the moment a caller reads the same item twice in one request.
//
// The casts are v3's (`:88-105`) and they matter: `id`, `location_id`, `category_id`, `quantity`,
// `value_cents`, `min_qty` and `favourite` are integers with the nullable ones preserved, `location`,
// `category`, `notes`, `serial` and `barcode` are `''` when the column is NULL, and `tags` is the
// naturally sorted pair list from `TagRepository::forItem()`.

import { type Sql, statement } from "../db/sql";
import { forItem } from "../taxonomy/tags";

/** `ItemRepository::COLS` `:33`. */
const COLS =
	"i.id, i.name, i.location_id, l.name AS location, i.category_id, c.name AS category, i.quantity, i.min_qty, i.expires_on, i.notes, i.image, i.value_cents, i.lent_to, i.lent_at, i.lent_due, i.purchase_date, i.serial, i.barcode, i.favourite, i.created_at, i.updated_at";

/** `ItemRepository::FROM` `:35`. */
const FROM =
	"FROM items i LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN categories c ON c.id = i.category_id";

/** One item as `read()` shapes it. */
export interface ItemFull extends Record<string, unknown> {
	readonly id: number;
	readonly name: string;
	readonly location_id: number | null;
	readonly location: string;
	readonly category_id: number | null;
	readonly category: string;
	readonly quantity: number;
	readonly min_qty: number | null;
	readonly expires_on: string | null;
	readonly notes: string;
	readonly image: string | null;
	readonly value_cents: number | null;
	readonly lent_to: string | null;
	readonly lent_at: string | null;
	readonly lent_due: string | null;
	readonly purchase_date: string | null;
	readonly serial: string;
	readonly barcode: string;
	readonly favourite: number;
	readonly created_at: string;
	readonly updated_at: string;
	readonly tags: ReadonlyArray<{ readonly id: number; readonly name: string }>;
}

const nullableInt = (value: unknown): number | null =>
	value === null || value === undefined ? null : Number(value);

/** `get()` `:68` / `read()` `:76-107`: the row with its names, typed numbers and tags, or `null`. */
export const getItem = async (sql: Sql, id: number): Promise<ItemFull | null> => {
	const rows = await sql.all(statement(`SELECT ${COLS} ${FROM} WHERE i.id = ?`, [id]));
	const row = rows[0];
	if (row === undefined) {
		return null;
	}
	const tags = await forItem(sql, id);
	return {
		...row,
		name: String(row.name),
		id: Number(row.id),
		location_id: nullableInt(row.location_id),
		category_id: nullableInt(row.category_id),
		quantity: Number(row.quantity),
		image: row.image === null || row.image === undefined ? null : String(row.image),
		location: row.location === null || row.location === undefined ? "" : String(row.location),
		category: row.category === null || row.category === undefined ? "" : String(row.category),
		notes: String(row.notes),
		value_cents: nullableInt(row.value_cents),
		serial: row.serial === null || row.serial === undefined ? "" : String(row.serial),
		barcode: row.barcode === null || row.barcode === undefined ? "" : String(row.barcode),
		min_qty: nullableInt(row.min_qty),
		favourite: Number(row.favourite),
		expires_on: row.expires_on === null || row.expires_on === undefined ? null : String(row.expires_on),
		lent_to: row.lent_to === null || row.lent_to === undefined ? null : String(row.lent_to),
		lent_at: row.lent_at === null || row.lent_at === undefined ? null : String(row.lent_at),
		lent_due: row.lent_due === null || row.lent_due === undefined ? null : String(row.lent_due),
		purchase_date:
			row.purchase_date === null || row.purchase_date === undefined ? null : String(row.purchase_date),
		created_at: String(row.created_at),
		updated_at: String(row.updated_at),
		tags,
	};
};

/** One photo: `PhotoRepository::list()` `:59-66`, cover (`position` 0) first. */
export interface ItemPhoto {
	readonly id: number;
	readonly file: string;
	readonly position: number;
}

/** `photos()` `:108-112`. */
export const itemPhotos = async (sql: Sql, itemId: number): Promise<ItemPhoto[]> => {
	const rows = await sql.all(
		statement("SELECT id, file, position FROM item_photos WHERE item_id = ? ORDER BY position, id", [itemId]),
	);
	return rows.map((row) => ({
		id: Number(row.id),
		file: String(row.file),
		position: Number(row.position),
	}));
};

/** One attachment, as `attachments()` `:114-120` reshapes the row. */
export interface ItemAttachment {
	readonly id: number;
	readonly name: string;
	readonly mime: string;
	readonly size: number;
	readonly file: string;
}

/** `attachments()` `:114-120`: `ORDER BY id`, the five fields the page prints. */
export const itemAttachments = async (sql: Sql, itemId: number): Promise<ItemAttachment[]> => {
	const rows = await sql.all(
		statement("SELECT id, file, name, mime, size FROM item_attachments WHERE item_id = ? ORDER BY id", [
			itemId,
		]),
	);
	return rows.map((row) => ({
		id: Number(row.id),
		name: String(row.name),
		mime: String(row.mime),
		size: Number(row.size),
		file: String(row.file),
	}));
};
