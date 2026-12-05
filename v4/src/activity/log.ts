// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Reading the item history (plan §5 S2.2e-1): `modules/Activity/ActivityLog.php`, 59 lines — `PAGE`
// `:9`, `PAGE_MAX` `:11`, `clampPage()` `:24-27` and `list()` `:32-47`.
//
// The item page asks for page 1 and at most 10 entries and decides `historyMore` from the extra row
// (`ItemController::show()` `:66`), so the clamp exists here for the `/activity` page that will use
// `list()` later — v3 has one reader for both, and porting half of it would be a second one.
//
// `LIMIT per + 1` is the whole trick: one more row than asked for tells the caller there is a next
// page, which is why `ItemView::item()` gets `array_slice($hist, 0, 10)` and `count($hist) > 10`.

import { type Sql, statement } from "../db/sql";

/** `ActivityLog::PAGE` `:9`. */
export const ACTIVITY_PAGE = 50;

/** `ActivityLog::PAGE_MAX` `:11`. */
export const ACTIVITY_PAGE_MAX = 100_000;

/** `clampPage()` `:24-27`. */
export const clampPage = (page: number): number => Math.max(1, Math.min(ACTIVITY_PAGE_MAX, page));

/** One row, as `list()`'s mapper builds it. */
export interface ActivityEntry {
	readonly id: number;
	readonly itemId: number | null;
	readonly itemName: string;
	readonly action: string;
	readonly details: Record<string, unknown>;
	readonly createdAt: string;
	readonly actor: string | null;
	/** `CASE WHEN i.id IS NULL THEN 0 ELSE 1 END`: the item still exists. */
	readonly exists: boolean;
}

/**
 * `list()` `:32-47`: up to `per + 1` entries, newest first. `details` is the stored JSON, decoded;
 * anything that is not an object reads as `{}` (v3's `is_array($details) ? $details : []`).
 */
export const listActivity = async (
	sql: Sql,
	itemId: number | null = null,
	page = 1,
	per = ACTIVITY_PAGE,
): Promise<ActivityEntry[]> => {
	const at = clampPage(page);
	const where = itemId !== null ? " WHERE a.item_id = ?" : "";
	const rows = await sql.all(
		statement(
			`SELECT a.id, a.item_id, a.item_name, a.action, a.details, a.created_at, a.actor, CASE WHEN i.id IS NULL THEN 0 ELSE 1 END AS item_exists
            FROM activity a LEFT JOIN items i ON i.id = a.item_id${where}
            ORDER BY a.id DESC LIMIT ${per + 1} OFFSET ${(at - 1) * per}`,
			itemId !== null ? [itemId] : [],
		),
	);
	return rows.map((row) => {
		let details: unknown;
		try {
			details = JSON.parse(String(row.details));
		} catch {
			details = null;
		}
		return {
			id: Number(row.id),
			itemId: row.item_id === null || row.item_id === undefined ? null : Number(row.item_id),
			itemName: String(row.item_name),
			action: String(row.action),
			details:
				details !== null && typeof details === "object" && !Array.isArray(details)
					? (details as Record<string, unknown>)
					: {},
			createdAt: String(row.created_at),
			actor: row.actor === null || row.actor === undefined ? null : String(row.actor),
			exists: Number(row.item_exists) === 1,
		};
	});
};
