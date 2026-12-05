// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The `activity` table's writer (plan §5 S2.2d, D424): `modules/Activity/ActivityLogger.php`, 58 lines
// — `log()` `:32-35`, `queue()` `:38-41` and `row()` `:47-57` — over the `ItemHistory` interface
// `modules/Core/Libraries/ItemHistory.php` (`log` `:19`, `queue` `:29`).
//
// This is the module Taxonomy's delete path needs and no other v4 slice had yet: v3 logs one row per
// item whose location or category it moves, in the SAME unit as the move, so a rolled-back delete
// takes its history with it (`L-1766`) — which is what `queue()` is for, and what
// `tests/Modules/Taxonomy/WriteFailureTest.php`'s `activity`/`INSERT` case asserts.
//
// The actor is v3's `current_actor()` (`app/Config/Services.php:533-556`): the signed-in account's
// name, or `null` for the command line, for sign-in off (the anonymous admin is a `guest`) and for a
// guest-browsing visitor. A caller passes it in, so this file needs no session.
//
// `details` is `json_encode(…, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)`; the three shapes v3
// writes (`{from,to,reason}`, `{changes:{…},reason}`) are built by their callers in insertion order,
// which is the order PHP's arrays keep and the order `JSON.stringify` prints.

import { type Sql, statement } from "../db/sql";

/** One row of `activity`, as `row()` `:47-57` builds it. */
export interface ActivityRow {
	readonly itemId: number | null;
	readonly itemName: string;
	readonly action: string;
	readonly details: Record<string, unknown>;
}

/** `ActivityLogger` `:21-58`. `now` is the request's clock in the app's stored form. */
export class ActivityLogger {
	constructor(
		private readonly actor: () => string | null,
		/** The request's clock in the app's stored form; `delete()` reuses it for `items.updated_at`. */
		readonly now: string,
	) {}

	/** `log()` `:32-35`: one row, its own INSERT. A failure throws — nothing to roll back with. */
	async log(sql: Sql, row: ActivityRow): Promise<void> {
		await sql.batch([statement(INSERT, params(row, this.now, this.actor()))]);
	}

	/**
	 * `queue()` `:38-41`: the same row, appended to a unit the caller is already building, so it is
	 * written with that unit's other steps or not at all.
	 */
	queue(unit: ReturnType<typeof statement>[], row: ActivityRow): void {
		unit.push(statement(INSERT, params(row, this.now, this.actor())));
	}
}

const INSERT =
	"INSERT INTO activity (item_id, item_name, action, details, created_at, actor) VALUES (?,?,?,?,?,?)";

/** `row()` `:47-57`, in the table's column order. */
const params = (row: ActivityRow, now: string, actor: string | null): readonly unknown[] => [
	row.itemId,
	row.itemName,
	row.action,
	JSON.stringify(row.details),
	now,
	actor,
];
