// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Favourites and "Recently viewed" (plan §5 S2.2f): `modules/Favourites/Favourites.php`, 140 lines —
// the cookie `apo_dev` `:26`, `COOKIE_SECONDS = 400 * 86400` `:28`, `MAX_AGE_DAYS = 90` `:30`,
// `set()` `:54-60`, `count()` `:62`, `scope()` `:68-76`, `items()` `:78-87`, `record()` `:89-130` and
// `clearRecent()` `:133-139`.
//
// Four things here are load-bearing rather than stylistic:
//
//   * `set()` writes `favourite` and leaves `updated_at` alone (`:59`). The list orders by
//     `updated_at`, so a star that touched it would move the starred row to the top of every list.
//   * `scope()` is `'*'` for a whole-install list, `'d:<32 hex>'` for this device, and `null` when the
//     device has no list yet — and READING never creates the cookie. Only `record()` does (`:98-104`),
//     which is why the list page with a device that has never opened an item draws no strip.
//   * `record()`'s three statements are one unit (`:110-129`): seq becomes the scope's highest plus
//     one, the row is inserted when absent, and everything past the limit is pruned. The 90-day sweep
//     runs when the sequence reaches a multiple of 50 — v3 evaluates that condition as a subquery on
//     D1 (`:120-125`) and as a read before the unit elsewhere; v4 uses the subquery form on every
//     backend, which is the D1 answer and the only one that cannot race with its own batch.
//   * `items()` at `:84` is a JOIN over `recent_views`, newest `seq` first, capped at the limit; a
//     non-positive limit answers nothing at all (`:80`), including for `record()` (`:91-93`).

import { UserError } from "../auth/users";
import { type Sql, statement } from "../db/sql";

/** `Favourites::COOKIE` `:26`. */
export const COOKIE = "apo_dev";

/** `COOKIE_SECONDS` `:28`: 400 days, as legacy `setcookie()` wrote it. */
export const COOKIE_SECONDS = 400 * 86_400;

/** `MAX_AGE_DAYS` `:30`. */
const MAX_AGE_DAYS = 90;

/** `RecentItems`'s row, as `items()` `:84` selects it. */
export interface RecentItem {
	readonly id: number;
	readonly name: string;
	readonly image: string | null;
	readonly favourite: number;
	readonly location: string;
}

/** What `Favourites` needs from `ItemList`: `find()` `:178-183` and `favouriteCount()` `:160-164`. */
export interface ItemFinds {
	find(id: number): Promise<{ readonly name: string; readonly favourite: boolean } | null>;
	favouriteCount(): Promise<number>;
}

/** `:55`: the sentence both arms answer for an item that does not exist. */
export const NOT_FOUND = "Item not found.";

/** `preg_match('/^[a-f0-9]{32}$/D', $v)` `:74`: exactly 32 lower-case hex characters. */
const DEVICE = /^[a-f0-9]{32}$/;

/** `(string)$_COOKIE[...]` as PHP's cookie parser can produce it: a string, or nothing. */
const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * `date('D, d M Y H:i:s', $t) . ' GMT'` — CI4's `Cookie::EXPIRES_FORMAT` (`D, d M Y H:i:s T`, GMT),
 * written out because the Worker has no `gmdate()`.
 */
const cookieDate = (seconds: number): string => {
	const at = new Date(seconds * 1000);
	const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	const two = (n: number): string => String(n).padStart(2, "0");
	return (
		`${days[at.getUTCDay()]}, ${two(at.getUTCDate())} ${months[at.getUTCMonth()]} ${at.getUTCFullYear()} ` +
		`${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())} GMT`
	);
};

/**
 * The `Set-Cookie` value `record()` answers with, as CI4's `Cookie::__toString()` writes it: 400 days,
 * `Path=/`, no Domain, not Secure, HttpOnly, SameSite=Lax (`Favourites.php:100-101`). `now` is in
 * Unix seconds; v3's `expires` is `time() + COOKIE_SECONDS`, a wall-clock reading.
 */
export const cookieLine = (device: string, nowSeconds: number): string => {
	const expires = nowSeconds + COOKIE_SECONDS;
	return (
		`${COOKIE}=${device}; Expires=${cookieDate(expires)}; Max-Age=${expires - nowSeconds}; ` +
		"Path=/; HttpOnly; SameSite=Lax"
	);
};

/**
 * `Favourites`: one request's view of the star and the recent list.
 *
 * `scopeSetting` is `recent_scope` (`db/settings-schema.ts:45`, default `device`), `limit` is
 * `recent_limit` (`:44`, default 8), and `deviceCookie` is the request's `apo_dev` value (absent or
 * malformed reads as "this device has no list yet").
 */
export class Favourites {
	private created: string | null = null;

	constructor(
		private readonly sql: Sql,
		private readonly items: ItemFinds,
		private readonly scopeSetting: string,
		private readonly limit: number,
		private readonly deviceCookie: unknown,
	) {}

	/** `set()` `:54-60`: star or unstar; `updated_at` stays, so the list order stays put. */
	async set(id: number, on: boolean): Promise<void> {
		if ((await this.items.find(id)) === null) {
			throw new UserError(NOT_FOUND, 404);
		}
		await this.sql.batch([statement("UPDATE items SET favourite = ? WHERE id = ?", [on ? 1 : 0, id])]);
	}

	/** `count()` `:62`: how many items are starred. */
	async count(): Promise<number> {
		return this.items.favouriteCount();
	}

	/**
	 * `scope()` `:68-76`: `'*'` for the install, `'d:<id>'` for this device, `null` when this device
	 * has no list yet. A device id created by `record()` this request takes precedence over the
	 * request's cookie, because v3 writes it into `$_COOKIE` (`:35`).
	 */
	scope(): string | null {
		if (this.scopeSetting === "install") {
			return "*";
		}
		const value = this.created ?? asText(this.deviceCookie);
		return DEVICE.test(value) ? `d:${value}` : null;
	}

	/** `items()` `:78-87`: the strip's rows, newest view first. */
	async itemsList(): Promise<RecentItem[]> {
		const scope = this.scope();
		if (this.limit <= 0 || scope === null) {
			return [];
		}
		const rows = await this.sql.all(
			statement(
				`SELECT i.id, i.name, i.image, i.favourite, COALESCE(l.name, '') AS location FROM recent_views r JOIN items i ON i.id = r.item_id
            LEFT JOIN locations l ON l.id = i.location_id WHERE r.scope = ? ORDER BY r.seq DESC LIMIT ${this.limit}`,
				[scope],
			),
		);
		return rows.map((row) => ({
			id: Number(row.id),
			name: String(row.name),
			image: row.image === null || row.image === undefined ? null : String(row.image),
			favourite: Number(row.favourite),
			location: String(row.location ?? ""),
		}));
	}

	/**
	 * `record()` `:89-130`: remember an item view. Answers the `Set-Cookie` line when this request
	 * created the device id, else `null` — the caller appends it to the session's own cookies rather
	 * than replacing them (`ItemController.php:76`).
	 *
	 * The three statements are one batch (v3: one unit, `:110-129`). `now` is the request's clock in
	 * the app's stored form (`Clock::now()`), and `wallSeconds` is the wall clock the cookie's
	 * `Expires` is measured from (v3's `time()`), which `APOTHEKE_CLOCK` does not move.
	 */
	async record(
		id: number,
		now: string,
		wallSeconds: number = Math.floor(Date.now() / 1000),
	): Promise<string | null> {
		if (this.limit <= 0) {
			return null;
		}
		let cookie: string | null = null;
		let scope = this.scope();
		if (scope === null) {
			const raw = crypto.getRandomValues(new Uint8Array(16));
			this.created = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
			scope = `d:${this.created}`;
			cookie = cookieLine(this.created, wallSeconds);
		}
		const max = "(SELECT COALESCE(MAX(seq), 0) FROM recent_views WHERE scope = ?)";
		// `gmdate('Y-m-d H:i:s', strtotime($now . ' UTC') - MAX_AGE_DAYS * 86400)` `:118`: the clock's own
		// instant, not the wall clock the cookie uses.
		const cut = new Date(Date.parse(`${now.replace(" ", "T")}Z`) - MAX_AGE_DAYS * 86_400_000)
			.toISOString()
			.slice(0, 19)
			.replace("T", " ");
		await this.sql.batch([
			statement(`UPDATE recent_views SET seq = ${max} + 1, viewed_at = ? WHERE scope = ? AND item_id = ?`, [
				scope,
				now,
				scope,
				id,
			]),
			statement(
				`INSERT INTO recent_views (scope, item_id, seq, viewed_at) SELECT ?, ?, m.s + 1, ? FROM (SELECT COALESCE(MAX(seq), 0) AS s FROM recent_views WHERE scope = ?) m` +
					" WHERE NOT EXISTS (SELECT 1 FROM recent_views WHERE scope = ? AND item_id = ?)",
				[scope, id, now, scope, scope, id],
			),
			statement(`DELETE FROM recent_views WHERE scope = ? AND seq <= ${max} - ?`, [scope, scope, this.limit]),
			statement(`DELETE FROM recent_views WHERE viewed_at < ? AND ${max} % 50 = 0`, [cut, scope]),
		]);
		return cookie;
	}

	/** `clearRecent()` `:133-139`: forget this device's (or the shared) list. */
	async clearRecent(): Promise<void> {
		const scope = this.scope();
		if (scope !== null) {
			await this.sql.batch([statement("DELETE FROM recent_views WHERE scope = ?", [scope])]);
		}
	}
}
