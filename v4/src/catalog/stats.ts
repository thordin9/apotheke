// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The overview's aggregates (plan §5 S2.2b): `modules/Catalog/Stats.php`, 296 lines — `totals()`
// `:97-114`, `addedSeries()` `:115-165`, `by()` `:166-202`, `rollup()` `:203-231`, `value()` `:232-244`
// and `locationsNested()` `:245`.
//
// v3 reads every aggregate in ONE batch (`prefetch()` `:40-78`, `Writes::rowsMany()`) and hands each
// result to the call that asks for it. v4 has no batch read (§10.1), so each aggregate is its own
// read; the values are the same and nothing in the page's bytes can see the difference.
//
// The two date expressions are v3's own, DST edge included: the added series groups by
// `date(created_at, '<offset> seconds')`, shifting the stored UTC stamp by THIS INSTANT's offset in
// the app's zone (not each row's), which is what makes a bucket edge right on all but two days a year.
// The buckets are then zero-filled from the first one, 30 days or 12 months back, in the app's zone.

import { type Sql, statement } from "../db/sql";
import { KINDS, type Kind, kindConfig } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";
import { Calendar } from "./calendar";

/** One bar of the overview: a kind's entry, "Other", or "No …". */
export interface Bar {
	readonly id: number | string | null;
	readonly name: string;
	readonly n: number;
	readonly other?: boolean;
}

/** `totals()`'s answer: the nine tiles. */
export interface Totals {
	readonly items: number;
	readonly qty: number;
	readonly week: number;
	readonly month: number;
	readonly low: number;
	readonly expiring: number;
	readonly expired: number;
	readonly locations: number;
	readonly categories: number;
}

/** One bucket of the "items added" series. */
export interface SeriesPoint {
	readonly key: string;
	readonly label: string;
	readonly n: number;
}

/** `value()`'s answer: purchase prices in cents. */
export interface ValueReport {
	readonly total: number;
	readonly priced: number;
	readonly by_location: readonly Bar[];
	readonly by_category: readonly Bar[];
}

const VALUE_TOTAL = "SELECT COALESCE(SUM(value_cents), 0) AS total, COUNT(value_cents) AS priced FROM items";
const VALUE_BY_CATEGORY = `SELECT c.id, c.name, SUM(i.value_cents) AS n FROM items i JOIN categories c ON c.id = i.category_id
	WHERE i.value_cents IS NOT NULL GROUP BY c.id, c.name, c.sort_key ORDER BY n DESC, c.sort_key, c.id`;
const NONE_VALUE_LOCATION = "SELECT COALESCE(SUM(value_cents), 0) AS n FROM items WHERE location_id IS NULL";
const NONE_VALUE_CATEGORY = "SELECT COALESCE(SUM(value_cents), 0) AS n FROM items WHERE category_id IS NULL";
const NESTED = "SELECT 1 AS x FROM locations WHERE parent_id IS NOT NULL LIMIT 1";

const int = (v: unknown): number => Number(v ?? 0);

export class Stats {
	constructor(
		private readonly sql: Sql,
		private readonly calendar: Calendar,
		/** The location tree, in tree order — `TaxonomyRepository::all('location')`. */
		private readonly locations: readonly TreeRow[],
	) {}

	/** `totals()` `:97-114`: the nine numbers the tiles print. */
	async totals(): Promise<Totals> {
		const today = this.calendar.today();
		const rows = await this.sql.all(
			statement(
				`SELECT COUNT(*) AS items, COALESCE(SUM(quantity), 0) AS qty,
				COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS week,
				COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS month,
				COALESCE(SUM(CASE WHEN min_qty IS NOT NULL AND quantity <= min_qty THEN 1 ELSE 0 END), 0) AS low,
				COALESCE(SUM(CASE WHEN expires_on IS NOT NULL AND expires_on >= ? AND expires_on <= ? THEN 1 ELSE 0 END), 0) AS expiring,
				COALESCE(SUM(CASE WHEN expires_on IS NOT NULL AND expires_on < ? THEN 1 ELSE 0 END), 0) AS expired
				FROM items`,
				[
					this.calendar.boundaryUtc("monday this week"),
					this.calendar.boundaryUtc("first day of this month"),
					today,
					this.calendar.soonUntil(),
					today,
				],
			),
		);
		const row = rows[0] ?? {};
		const counts = await this.sql.all(statement("SELECT COUNT(*) AS n FROM locations"));
		const cats = await this.sql.all(statement("SELECT COUNT(*) AS n FROM categories"));
		return {
			items: int(row.items),
			qty: int(row.qty),
			week: int(row.week),
			month: int(row.month),
			low: int(row.low),
			expiring: int(row.expiring),
			expired: int(row.expired),
			locations: int(counts[0]?.n),
			categories: int(cats[0]?.n),
		};
	}

	/**
	 * `addedSeries()` `:115-165`: items added per local day (last 30) or per month (last 12),
	 * zero-filled, each point keyed by `Y-m-d` / `Y-m` and labelled `15 Jun` / `Jun 26`.
	 */
	async addedSeries(unit: "day" | "month"): Promise<SeriesPoint[]> {
		const day = unit === "day";
		const today = this.calendar.today();
		const start = day
			? this.calendar.stepDays(today, -29)
			: this.calendar.stepMonths(this.calendar.monthStart(today), -11);
		const count = day ? 30 : 12;
		const offset = this.calendar.offsetSeconds(new Date(`${today}T00:00:00Z`));
		const expr = day ? "date(created_at, ?)" : "strftime('%Y-%m', created_at, ?)";
		const mod = `${offset >= 0 ? "+" : ""}${offset} seconds`;
		const rows = await this.sql.all(
			statement(`SELECT ${expr} AS k, COUNT(*) AS n FROM items WHERE created_at >= ? GROUP BY 1`, [
				mod,
				this.calendar.midnightUtc(start),
			]),
		);
		const byKey = new Map<string, number>();
		for (const row of rows) {
			byKey.set(String(row.k), int(row.n));
		}
		const out: SeriesPoint[] = [];
		let at = start;
		for (let i = 0; i < count; i++) {
			if (day) {
				const key = at;
				out.push({ key, label: Calendar.dayLabel(key), n: byKey.get(key) ?? 0 });
				at = this.calendar.stepDays(at, 1);
			} else {
				const key = Calendar.monthKey(at);
				out.push({ key, label: Calendar.monthLabel(at), n: byKey.get(key) ?? 0 });
				at = this.calendar.stepMonths(at, 1);
			}
		}
		return out;
	}

	/** `by()` `:166-183`: a kind's top `n` entries by item count, plus "Other" and "No …". */
	async by(kind: Kind, n = 5): Promise<Bar[]> {
		if (kind === "location") {
			return this.bucket(await this.rollup(), kind, n);
		}
		const config = kindConfig(kind);
		const rows = await this.sql.all(
			statement(`SELECT x.id, x.name, COUNT(i.id) AS n FROM items i JOIN ${config.table} x ON x.id = i.${config.col}
				GROUP BY x.id, x.name, x.sort_key ORDER BY n DESC, x.sort_key, x.id`),
		);
		return this.bucket(
			rows.map((row) => ({ id: Number(row.id), name: String(row.name), n: int(row.n) })),
			kind,
			n,
		);
	}

	/**
	 * `rollup()` `:203-231`: counts (or summed prices) per TOP-LEVEL location, each including its
	 * sub-locations, sorted by size then tree order.
	 */
	async rollup(
		measure: "count" | "value" = "count",
	): Promise<Array<{ id: number; name: string; n: number }>> {
		const byId = new Map<number, TreeRow>();
		for (const row of this.locations) {
			byId.set(row.id, row);
		}
		const root = new Map<number, number>();
		for (const id of byId.keys()) {
			let r = id;
			// `LocationTree::MAX_DEPTH + 1` is the ceiling v3 puts on the walk; the map is finite anyway.
			for (let i = 0; i <= 66; i++) {
				const parent = byId.get(r)?.parent_id ?? null;
				if (parent === null || !byId.has(parent)) {
					break;
				}
				r = parent;
			}
			root.set(id, r);
		}
		const agg = measure === "value" ? "COALESCE(SUM(value_cents), 0)" : "COUNT(*)";
		const sql = `SELECT location_id, ${agg} AS n FROM items WHERE location_id IS NOT NULL${
			measure === "value" ? " AND value_cents IS NOT NULL" : ""
		} GROUP BY location_id`;
		const sum = new Map<number, number>();
		for (const row of await this.sql.all(statement(sql))) {
			const r = root.get(Number(row.location_id));
			if (r !== undefined) {
				sum.set(r, (sum.get(r) ?? 0) + int(row.n));
			}
		}
		const position = new Map<number, number>(Array.from(byId.keys()).map((id, at) => [id, at] as const));
		const out = [...sum.entries()].map(([id, n]) => ({ id, name: byId.get(id)?.name ?? "", n }));
		out.sort((a, b) => (b.n !== a.n ? b.n - a.n : (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0)));
		return out;
	}

	/** `value()` `:232-244`: the purchase-price report. */
	async value(n = 5): Promise<ValueReport> {
		const rows = await this.sql.all(statement(VALUE_TOTAL));
		const row = rows[0] ?? {};
		const byLoc = (await this.rollup("value")).filter((entry) => entry.n > 0);
		const byCat = (await this.sql.all(statement(VALUE_BY_CATEGORY))).map((r) => ({
			id: Number(r.id),
			name: String(r.name),
			n: int(r.n),
		}));
		return {
			total: int(row.total),
			priced: int(row.priced),
			by_location: await this.bucket(byLoc, "location", n, NONE_VALUE_LOCATION),
			by_category: await this.bucket(byCat, "category", n, NONE_VALUE_CATEGORY),
		};
	}

	/** `locationsNested()` `:245-248`: whether any location sits inside another. */
	async locationsNested(): Promise<boolean> {
		return (await this.sql.all(statement(NESTED))).length > 0;
	}

	/** `bucket()` `:253-268`: the top `n`, "Other (k)" for the rest, and the "No …" row when non-zero. */
	private async bucket(
		rows: ReadonlyArray<{ id: number | string | null; name: string; n: number }>,
		kind: Kind,
		n: number,
		noneSql = `SELECT COUNT(*) AS n FROM items WHERE ${kindConfig(kind).col} IS NULL`,
	): Promise<Bar[]> {
		const top: Bar[] = rows.slice(0, n).map((row) => ({ id: row.id, name: row.name, n: row.n }));
		const rest = rows.slice(n);
		if (rest.length > 0) {
			top.push({
				id: null,
				name: `Other (${rest.length})`,
				n: rest.reduce((sum, row) => sum + row.n, 0),
				other: true,
			});
		}
		const unassigned = int((await this.sql.all(statement(noneSql)))[0]?.n);
		if (unassigned > 0) {
			top.push({ id: "none", name: kind === "location" ? "No location" : "No category", n: unassigned });
		}
		return top;
	}
}

/** `Kind::KINDS`, re-exported so the view iterates the same list. */
export { KINDS };
