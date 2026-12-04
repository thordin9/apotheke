// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The list's queries (plan §5 S2.2b): `modules/Catalog/ItemList.php`, 214 lines — `search()`
// `:48-132`, `stats()` `:135-139` with its `statsRead()` `:147-158`, `favouriteCount()` `:160-164`,
// `find()` `:178-183`, `clampPage()` `:37-40` and `subtree()` `:186-204`.
//
// One divergence, named rather than hidden: v3 reads the count and the page in ONE round trip
// (`Writes::rowsMany()` `:117-121`, a D1 batch whose second result is a row list). v4's `Sql` has one
// read and one batch, and a batch carries counts rather than rows (§10.1), so the two statements run
// as two reads. The rows and the order are identical; only the number of round trips differs, which is
// why nothing in the page's bytes can see it.
//
// The best-match rerank `:109-113` is here and not in the view: when a search has no explicit sort,
// the first 1,000 matched ids become a `CASE` that orders the page before the default order does. It
// is what makes `?q=…` list the best match first instead of the newest row.

import { type Sql, statement } from "../db/sql";
import type { Calendar } from "./calendar";
import { type Filters, norm } from "./filters";
import { type Match, SearchIndex } from "./search-index";

/** `PAGE_MAX` `:23`: the highest page number `clampPage()` allows. */
export const PAGE_MAX = 100000;

/** `FROM` `:25`: the two left joins every list row carries its names from. */
const FROM =
	"FROM items i LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN categories c ON c.id = i.category_id";

/** One list row, as the card renders it. */
export interface ItemRow extends Record<string, unknown> {
	readonly id: number;
	readonly name: string;
	readonly location_id: number | null;
	readonly location: string;
	readonly category_id: number | null;
	readonly category: string;
	readonly quantity: number;
	readonly min_qty: number | null;
	readonly image: string | null;
	readonly lent_to: string | null;
	readonly lent_due: string | null;
	readonly expires_on: string | null;
	readonly favourite: number;
	/** `SearchIndex::highlight()` of the name; only when a search matched. */
	readonly hl?: string;
	/** `SearchIndex::snippet()`; only when a search matched. */
	readonly snip?: string;
}

/** `search()`'s answer. */
export interface SearchResult {
	readonly items: readonly ItemRow[];
	readonly total: number;
	readonly more: boolean;
	readonly fixed: Readonly<Record<string, string>>;
}

/** The totals the page's header and the overview's summary print. */
export interface Brief {
	readonly items: number;
	readonly qty: number;
	readonly unassigned: number;
	readonly uncategorized: number;
}

const int = (v: unknown): number => Number(v ?? 0);

export class ItemList {
	constructor(
		private readonly sql: Sql,
		private readonly index: SearchIndex,
		private readonly calendar: Calendar,
		private readonly pageSize: number,
	) {}

	/** `clampPage()` `:37-40`: 1 … 100,000. */
	static clampPage(page: number): number {
		return Math.max(1, Math.min(PAGE_MAX, page));
	}

	/**
	 * `search()` `:48-132`: one page of the list and its total.
	 *
	 * Every word must match (name, tags, other fields, category or location path); the location filter
	 * expands through its sub-locations; the stock/expiry/favourites/lending clauses are v3's own
	 * SQL, which is why they are strings here and not a query builder.
	 */
	async search(
		q: string,
		f: Filters,
		sort: string,
		defaultSort: string,
		page: number,
		pageSize: number = this.pageSize,
	): Promise<SearchResult> {
		const n = norm(f);
		const where: string[] = [];
		const args: unknown[] = [];
		let match: Match | null = null;
		if (SearchIndex.tokens(q).length > 0) {
			match = await this.index.match(q);
			if (match.ids.length === 0) {
				where.push("1 = 0");
			} else {
				where.push(`i.id IN (${match.ids.map(() => "?").join(",")})`);
				args.push(...match.ids);
			}
		}
		for (const [key, col] of [
			["loc", "i.location_id"],
			["cat", "i.category_id"],
		] as ReadonlyArray<readonly [string, string]>) {
			const v = n[key] ?? "";
			if (v === "none") {
				where.push(`${col} IS NULL`);
			} else if (v !== "" && /^\d+$/.test(v)) {
				// a location filter includes everything stored in its sub-locations
				const ids = key === "loc" ? await this.subtree(Number(v)) : [Number(v)];
				where.push(`${col} IN (${ids.map(() => "?").join(",")})`);
				args.push(...ids);
			}
		}
		const tag = n.tag ?? "";
		if (/^\d+$/.test(tag)) {
			where.push("EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id AND it.tag_id = ?)");
			args.push(Number(tag));
		}
		const today = this.calendar.today();
		if ((n.stock ?? "") === "low") {
			where.push("(i.min_qty IS NOT NULL AND i.quantity <= i.min_qty)");
		}
		if ((n.exp ?? "") === "expired") {
			where.push("i.expires_on IS NOT NULL AND i.expires_on < ?");
			args.push(today);
		}
		if ((n.exp ?? "") === "soon") {
			where.push("i.expires_on IS NOT NULL AND i.expires_on >= ? AND i.expires_on <= ?");
			args.push(today, this.calendar.soonUntil());
		}
		if ((n.fav ?? "") === "1") {
			where.push("i.favourite = 1");
		}
		if ((n.lend ?? "") === "out") {
			where.push("i.lent_to IS NOT NULL");
		}
		if ((n.lend ?? "") === "overdue") {
			where.push("i.lent_to IS NOT NULL AND i.lent_due IS NOT NULL AND i.lent_due < ?");
			args.push(today);
		}
		const w = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		let order: string;
		switch (sort) {
			case "name":
				order = "i.sort_key ASC, i.id DESC";
				break;
			case "location":
				order = "CASE WHEN l.id IS NULL THEN 1 ELSE 0 END, l.sort_key ASC, i.sort_key ASC, i.id DESC";
				break;
			case "category":
				order = "CASE WHEN c.id IS NULL THEN 1 ELSE 0 END, c.sort_key ASC, i.sort_key ASC, i.id DESC";
				break;
			case "qty":
				order = "i.quantity DESC, i.sort_key ASC, i.id DESC";
				break;
			case "value":
				order =
					"CASE WHEN i.value_cents IS NULL THEN 1 ELSE 0 END, i.value_cents DESC, i.sort_key ASC, i.id DESC";
				break;
			default:
				order = "i.updated_at DESC, i.id DESC";
		}
		if (match !== null && match.ids.length > 0 && sort === defaultSort) {
			// searching without an explicit sort: best match first
			const rank = match.ids.slice(0, 1000);
			const cases = rank.map((id, at) => `WHEN ${id} THEN ${at}`).join(" ");
			order = `CASE i.id ${cases} ELSE ${rank.length} END, ${order}`;
		}
		const at = ItemList.clampPage(page);
		const offset = (at - 1) * pageSize;
		const counted = await this.sql.all(statement(`SELECT COUNT(*) AS n ${FROM} ${w}`, args));
		const total = int(counted[0]?.n);
		const rows = await this.sql.all(
			statement(
				`SELECT i.id, i.name, i.location_id, COALESCE(l.name, '') AS location, i.category_id, COALESCE(c.name, '') AS category,
					i.quantity, i.min_qty, i.image, i.lent_to, i.lent_due, i.expires_on, i.favourite
					${FROM} ${w} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${offset}`,
				args,
			),
		);
		const items: ItemRow[] = [];
		for (const row of rows) {
			const item: Record<string, unknown> = {
				...row,
				id: Number(row.id),
				location_id:
					row.location_id === null || row.location_id === undefined ? null : Number(row.location_id),
				category_id:
					row.category_id === null || row.category_id === undefined ? null : Number(row.category_id),
				quantity: int(row.quantity),
				min_qty: row.min_qty === null || row.min_qty === undefined ? null : Number(row.min_qty),
				favourite: int(row.favourite),
			};
			if (match !== null) {
				item.hl = SearchIndex.highlight(String(row.name), match.terms);
				item.snip = await this.index.snippet(Number(row.id), match.terms);
			}
			items.push(item as unknown as ItemRow);
		}
		return {
			items,
			total,
			more: offset + items.length < total,
			fixed: match === null ? {} : match.fixed,
		};
	}

	/** `stats()` `:135-139`: the four counts the list's header and summary print. */
	async stats(): Promise<Brief> {
		const rows = await this.sql.all(
			statement(`SELECT COUNT(*) AS items, COALESCE(SUM(quantity),0) AS qty,
				COALESCE(SUM(CASE WHEN location_id IS NULL THEN 1 ELSE 0 END),0) AS unassigned,
				COALESCE(SUM(CASE WHEN category_id IS NULL THEN 1 ELSE 0 END),0) AS uncategorized FROM items`),
		);
		const row = rows[0] ?? {};
		return {
			items: int(row.items),
			qty: int(row.qty),
			unassigned: int(row.unassigned),
			uncategorized: int(row.uncategorized),
		};
	}

	/** `favouriteCount()` `:160-164`: how many items are starred. */
	async favouriteCount(): Promise<number> {
		const rows = await this.sql.all(statement("SELECT COUNT(*) AS n FROM items WHERE favourite = 1"));
		return int(rows[0]?.n);
	}

	/** `find()` `:178-183`: an item's name and star, or `null` when there is no such item. */
	async find(id: number): Promise<{ readonly name: string; readonly favourite: boolean } | null> {
		const rows = await this.sql.all(statement("SELECT name, favourite FROM items WHERE id = ?", [id]));
		const row = rows[0];
		return row === undefined ? null : { name: String(row.name), favourite: int(row.favourite) !== 0 };
	}

	/**
	 * `subtree()` `:186-204`: the location and every location below it, breadth-first over one read of
	 * the parent links. A cycle is not possible on the page's own writes but is not assumed away: the
	 * `seen` map is what stops it.
	 */
	async subtree(id: number): Promise<number[]> {
		const byParent = new Map<number, number[]>();
		for (const row of await this.sql.all(
			statement("SELECT id, parent_id FROM locations WHERE parent_id IS NOT NULL"),
		)) {
			const parent = Number(row.parent_id);
			const list = byParent.get(parent) ?? [];
			list.push(Number(row.id));
			byParent.set(parent, list);
		}
		const out = [id];
		const seen = new Set<number>([id]);
		for (let i = 0; i < out.length; i++) {
			for (const child of byParent.get(out[i] as number) ?? []) {
				if (!seen.has(child)) {
					seen.add(child);
					out.push(child);
				}
			}
		}
		return out;
	}
}
