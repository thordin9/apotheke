// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Full-text search (plan §5 S2.2b): `modules/Search/SearchIndex.php`, 480 lines, ported to the
// reading half this slice needs — `engine()` `:35`, `fingerprint()` `:69`, `ensure()` `:89`,
// `documents()` `:107`, `rebuild()` `:140`, `tokens()` `:160`, `parts()` `:165`, `idsLike()` `:169`,
// `idsPrefix()` `:177`, `fuzzyTerms()` `:212`, `lev()` `:250`, `match()` `:274`, `highlight()` `:398`
// and `snippet()` `:422`.
//
// `ensure()` WRITES, inside a GET, and that is v3's design rather than a shortcut (D410): the index is
// derived from `items`, rebuilt when a cheap fingerprint of the catalog moves, and holds no
// user-authored data. Without it there is no index at all and `search()` answers `1 = 0`.
//
// Two things are v3's, deliberately:
//
//   * `engine()` probes the database on every request instead of remembering a migration's outcome —
//     FTS5 is optional on every backend (migration 0019 creates it `optional`), so `fts5` when
//     `search_fts` answers, `like` when it does not.
//   * the ranking is done in the language, not in SQL: field weights (name 10, tags 5, other 2), a
//     start-of-word bonus, a whole-field bonus, and — only under FTS5 — `bm25`'s own score capped at
//     five. That is what makes the two engines agree on the ORDER, and the capture pins the ids.
//
// Not ported: `trgm()` `:48` and the `pg`/`ts_rank` branch. v4's drivers are `d1`, `sqlite` and
// `rqlite`; the branch is reached only under a PostgreSQL test host v4 does not have, so it is a
// named divergence (D411), not an omission.

import { type Sql, statement } from "../db/sql";
import { md5 } from "../html/md5";
import { fold } from "../platform/text";
import { all as taxonomyAll } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";

/** `MAX_HITS` `:23`. */
export const MAX_HITS = 5000;

/** What `match()` answers. */
export interface Match {
	readonly ids: readonly number[];
	readonly terms: readonly string[];
	/** typo => the word it was read as. */
	readonly fixed: Readonly<Record<string, string>>;
}

/** One item's searchable texts, before folding. */
interface Doc {
	readonly name: string;
	readonly tags: string;
	readonly other: string;
}

/** `SELECT … inList()`: `?,?,…` — one placeholder per value, the only form all three drivers take. */
const inList = (n: number): string => Array.from({ length: n }, () => "?").join(",");

/** `Text::fold()` of one character, as `highlight()` needs it: a fold may change the length (`ß`). */
const foldChars = (text: string): string[] => Array.from(fold(text));

export class SearchIndex {
	private engineCache: string | null = null;

	constructor(
		private readonly sql: Sql,
		private readonly typos: boolean,
	) {}

	/** `engine()` `:35`: `'fts5'` when the virtual table answers, else `'like'`. */
	async engine(): Promise<string> {
		if (this.engineCache !== null) {
			return this.engineCache;
		}
		try {
			await this.sql.all(statement("SELECT rowid FROM search_fts LIMIT 0"));
			this.engineCache = "fts5";
		} catch {
			this.engineCache = "like";
		}
		return this.engineCache;
	}

	/**
	 * `fingerprint()` `:69-90`: an md5 over everything that goes into a document — the items' ids and
	 * update stamps, the taxonomy's names and parents, the tags and their links — each row's columns
	 * joined by `\x1f` and each statement by `\x1d`.
	 */
	async fingerprint(): Promise<string> {
		let text = "";
		for (const sql of [
			"SELECT id, updated_at, location_id, category_id, lent_to, barcode, serial FROM items ORDER BY id",
			"SELECT id, name, parent_id FROM locations ORDER BY id",
			"SELECT id, name FROM categories ORDER BY id",
			"SELECT id, name FROM tags ORDER BY id",
			"SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id",
		]) {
			for (const row of await this.rows(sql)) {
				text += `${Object.values(row)
					.map((v) => (v === null || v === undefined ? "" : String(v)))
					.join("\x1f")}\x1e`;
			}
			text += "\x1d";
		}
		return md5(text);
	}

	/**
	 * `ensure()` `:89-107`: rebuild when the catalog moved since the last build. The engine is probed
	 * before the batch — a failed probe inside it would fail the rebuild — the documents are read
	 * before it too (one batch is the unit of work), and the fingerprint row is written last.
	 */
	async ensure(): Promise<void> {
		const engine = await this.engine();
		const fingerprint = await this.fingerprint();
		const stored = await this.rows("SELECT v FROM search_meta WHERE k = 'fingerprint'");
		if (stored[0] !== undefined && String(stored[0].v) === fingerprint) {
			return;
		}
		const docs = await this.documents();
		const batch = [...this.rebuildStatements(docs, engine === "fts5")];
		batch.push(statement("DELETE FROM search_meta WHERE k = 'fingerprint'"));
		batch.push(statement("INSERT INTO search_meta (k, v) VALUES ('fingerprint', ?)", [fingerprint]));
		await this.sql.batch(batch);
	}

	/** `documents()` `:107-138`: one folded-source document per item, keyed by id. */
	async documents(): Promise<Map<number, Doc>> {
		const tags = new Map<number, string[]>();
		for (const row of await this.rows(
			"SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id ORDER BY t.sort_key, t.id",
		)) {
			const id = Number(row.item_id);
			const list = tags.get(id) ?? [];
			list.push(String(row.name));
			tags.set(id, list);
		}
		const cats = new Map<number, string>();
		for (const row of await this.rows("SELECT id, name FROM categories")) {
			cats.set(Number(row.id), String(row.name));
		}
		const locs = new Map<number, TreeRow>();
		for (const row of await taxonomyAll(this.sql, "location")) {
			locs.set(row.id, row);
		}
		const docs = new Map<number, Doc>();
		for (const row of await this.rows(
			"SELECT id, name, notes, serial, barcode, lent_to, location_id, category_id FROM items ORDER BY id",
		)) {
			const lines: string[] = [];
			const id = Number(row.id);
			const locationId =
				row.location_id === null || row.location_id === undefined ? null : Number(row.location_id);
			const categoryId =
				row.category_id === null || row.category_id === undefined ? null : Number(row.category_id);
			const values: ReadonlyArray<readonly [string, string]> = [
				["Location", locationId !== null ? (locs.get(locationId)?.path ?? "") : ""],
				["Category", categoryId !== null ? (cats.get(categoryId) ?? "") : ""],
				["Notes", String(row.notes ?? "").trim()],
				["Serial", String(row.serial ?? "")],
				["Barcode", String(row.barcode ?? "")],
				["Lent to", String(row.lent_to ?? "")],
			];
			for (const [label, value] of values) {
				if (value !== "") {
					// `preg_replace('/\s+/u', ' ', $v)`: one space for every run of whitespace.
					lines.push(`${label}: ${value.replace(/\s+/gu, " ")}`);
				}
			}
			docs.set(id, {
				name: String(row.name),
				tags: (tags.get(id) ?? []).join(", "),
				other: lines.join("\n"),
			});
		}
		return docs;
	}

	/** `rebuild()` `:140-156`, as statements for the caller's one batch. */
	private rebuildStatements(docs: Map<number, Doc>, fts: boolean): ReturnType<typeof statement>[] {
		const out: Array<ReturnType<typeof statement>> = [statement("DELETE FROM search_docs")];
		if (fts) {
			out.push(statement("DELETE FROM search_fts"));
		}
		for (const [id, doc] of docs) {
			const folded = [
				fold(doc.name),
				fold(doc.tags),
				fold(doc.other.replace(/^[A-Za-z ]+: /gm, "")),
			] as const;
			out.push(
				statement("INSERT INTO search_docs (item_id, name_f, tags_f, other_f, other) VALUES (?,?,?,?,?)", [
					id,
					folded[0],
					folded[1],
					folded[2],
					doc.other,
				]),
			);
			if (fts) {
				out.push(
					statement("INSERT INTO search_fts (rowid, name, tags, other) VALUES (?,?,?,?)", [id, ...folded]),
				);
			}
		}
		return out;
	}

	/** `tokens()` `:160-163`: the query's folded words, deduplicated in first-seen order. */
	static tokens(q: string): string[] {
		return Array.from(
			new Set(
				fold(q.trim())
					.split(/\s+/u)
					.filter((part) => part !== ""),
			),
		);
	}

	/** `parts()` `:165-168`: the letter/digit runs of one token. */
	static parts(token: string): string[] {
		return token.split(/[^\p{L}\p{N}]+/u).filter((part) => part !== "");
	}

	/** `idsLike()` `:169-174`: a substring match over the three folded fields. */
	private async idsLike(token: string): Promise<number[]> {
		const like = `%${token.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
		const rows = await this.rows(
			"SELECT item_id FROM search_docs WHERE name_f LIKE ? ESCAPE '!' OR tags_f LIKE ? ESCAPE '!' OR other_f LIKE ? ESCAPE '!'",
			[like, like, like],
		);
		return rows.map((row) => Number(row.item_id));
	}

	/** `idsPrefix()` `:177-201`: a plain word's prefix match, which only FTS5 can do. */
	private async idsPrefix(token: string): Promise<number[]> {
		const parts = SearchIndex.parts(token);
		if (parts.length !== 1 || parts[0] !== token) {
			return [];
		}
		if ((await this.engine()) !== "fts5") {
			return [];
		}
		const rows = await this.rows("SELECT rowid AS item_id FROM search_fts WHERE search_fts MATCH ?", [
			parts.map(ftsTerm).join(" AND "),
		]);
		return rows.map((row) => Number(row.item_id));
	}

	/** `typoBudget()` `:216-221`: one typo under eight letters, two above it, none under four. */
	private static typoBudget(token: string): number {
		const n = Array.from(token).length;
		return n < 4 ? 0 : n < 8 ? 1 : 2;
	}

	/**
	 * `fuzzyTerms()` `:212-249`: close words out of the index's own vocabulary, best first, at most
	 * five. A word matches whole, or by its start (so `screwdrivr` finds `screwdrivers`).
	 */
	private async fuzzyTerms(token: string): Promise<string[]> {
		const max = SearchIndex.typoBudget(token);
		if (max === 0 || !/^[\p{L}\p{N}]+$/u.test(token)) {
			return [];
		}
		const n = Array.from(token).length;
		let vocab: string[];
		if ((await this.engine()) === "fts5") {
			const rows = await this.rows(
				"SELECT term FROM search_fts_v WHERE length(term) BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER)",
				[Math.max(1, n - max), n + max + 6],
			);
			vocab = rows.map((row) => String(row.term));
		} else {
			const seen = new Set<string>();
			for (const row of await this.rows("SELECT name_f, tags_f, other_f FROM search_docs")) {
				const text = [row.name_f, row.tags_f, row.other_f]
					.map((v) => (v === null || v === undefined ? "" : String(v)))
					.join(" ");
				for (const word of SearchIndex.parts(text)) {
					seen.add(word);
				}
			}
			vocab = [...seen];
		}
		const best = new Map<string, number>();
		for (const word of vocab) {
			const m = Array.from(word).length;
			if (m < n - max) {
				continue;
			}
			const whole = SearchIndex.lev(token, word);
			const distance = Math.min(
				whole,
				m > n ? SearchIndex.lev(token, Array.from(word).slice(0, n).join("")) + 1 : Number.MAX_SAFE_INTEGER,
			);
			if (distance <= max) {
				best.set(word, distance);
			}
		}
		// `asort()` sorts by distance, keeping insertion order for a tie.
		return [...best.entries()]
			.sort((a, b) => a[1] - b[1])
			.map(([word]) => word)
			.slice(0, 5);
	}

	/** `lev()` `:250-272`: Levenshtein distance on characters. */
	static lev(a: string, b: string): number {
		if (a === b) {
			return 0;
		}
		const left = Array.from(a);
		const right = Array.from(b);
		let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
		for (let i = 0; i < left.length; i++) {
			const cur = [i + 1];
			for (let j = 0; j < right.length; j++) {
				cur.push(
					Math.min(
						(prev[j + 1] as number) + 1,
						(cur[j] as number) + 1,
						(prev[j] as number) + (left[i] === right[j] ? 0 : 1),
					),
				);
			}
			prev = cur;
		}
		return prev[right.length] as number;
	}

	/**
	 * `match()` `:274-396`: the ids, best first, the folded terms to highlight, and `typo => word` for
	 * every token the typo pass rescued.
	 */
	async match(q: string): Promise<Match> {
		const tokens = SearchIndex.tokens(q);
		if (tokens.length === 0) {
			return { ids: [], terms: [], fixed: {} };
		}
		await this.ensure();
		const sets: Map<number, true>[] = [];
		const terms: string[] = [];
		const fixed: Record<string, string> = {};
		const weak = new Map<string, string[]>();
		for (const token of tokens) {
			const ids = new Map<number, true>((await this.idsLike(token)).map((id) => [id, true] as const));
			for (const id of await this.idsPrefix(token)) {
				ids.set(id, true);
			}
			terms.push(token);
			if (ids.size === 0 && this.typos) {
				const close = await this.fuzzyTerms(token);
				for (const word of close) {
					for (const id of await this.idsLike(word)) {
						ids.set(id, true);
					}
				}
				if (ids.size > 0 && close.length > 0) {
					fixed[token] = close[0] as string;
					weak.set(token, close);
					terms.push(...close);
				}
			}
			sets.push(ids);
		}
		let hit = sets.shift() as Map<number, true>;
		for (const set of sets) {
			const next = new Map<number, true>();
			for (const id of hit.keys()) {
				if (set.has(id)) {
					next.set(id, true);
				}
			}
			hit = next;
		}
		if (hit.size === 0) {
			return { ids: [], terms: [...new Set(terms)], fixed };
		}
		const ids = [...hit.keys()].slice(0, MAX_HITS);
		const score = new Map<number, number>(ids.map((id) => [id, 0] as const));
		for (let at = 0; at < ids.length; at += 500) {
			const chunk = ids.slice(at, at + 500);
			const rows = await this.rows(
				`SELECT item_id, name_f, tags_f, other_f FROM search_docs WHERE item_id IN (${inList(chunk.length)})`,
				chunk,
			);
			for (const row of rows) {
				const name = String(row.name_f);
				const tags = String(row.tags_f);
				const other = String(row.other_f);
				let sum = 0;
				for (const token of tokens) {
					const k = weak.has(token) ? 0.5 : 1;
					let best = 0;
					for (const word of weak.get(token) ?? [token]) {
						for (const [field, weight] of [
							[name, 10],
							[tags, 5],
							[other, 2],
						] as ReadonlyArray<readonly [string, number]>) {
							const pos = field.indexOf(word);
							if (pos < 0) {
								continue;
							}
							const before = Array.from(field.slice(0, pos));
							const at0 = pos === 0 || !/[\p{L}\p{N}]/u.test(before[before.length - 1] ?? "");
							best = Math.max(best, weight * (at0 ? 1.5 : 1) * (field === name && name === word ? 2 : 1));
						}
					}
					sum += best * k;
				}
				score.set(Number(row.item_id), sum);
			}
		}
		const parts = terms.flatMap((term) => SearchIndex.parts(term));
		if ((await this.engine()) === "fts5" && parts.length > 0) {
			const rows = await this.rows(
				"SELECT rowid AS id, bm25(search_fts, 10.0, 5.0, 1.0) AS r FROM search_fts WHERE search_fts MATCH ?",
				[parts.map(ftsTerm).join(" OR ")],
			);
			for (const row of rows) {
				const id = Number(row.id);
				const current = score.get(id);
				if (current !== undefined) {
					score.set(id, current + Math.min(5, -Number(row.r)));
				}
			}
		}
		// `uksort()`: score descending, then id descending (newer first), stable by construction.
		const ordered = [...score.entries()]
			.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : b[0] - a[0]))
			.map(([id]) => id);
		return { ids: ordered, terms: [...new Set(terms)], fixed };
	}

	/**
	 * `highlight()` `:398-446`: escape `text` and wrap every occurrence of the folded `terms` in
	 * `<mark>`, mapping the folded positions back onto the original characters — so a match on `e`
	 * marks `é`, and `ß` folds into two characters that mark one.
	 */
	static highlight(text: string, terms: readonly string[]): string {
		const chars = Array.from(text);
		if (chars.length === 0 || terms.length === 0) {
			return escapeHtml(text);
		}
		let folded = "";
		const map: number[] = [];
		for (let i = 0; i < chars.length; i++) {
			for (const fc of foldChars(chars[i] as string)) {
				folded += fc;
				map.push(i);
			}
		}
		const on = new Array<boolean>(chars.length).fill(false);
		const foldedChars = Array.from(folded);
		for (const term of terms) {
			const termChars = Array.from(term);
			if (termChars.length === 0) {
				continue;
			}
			let offset = 0;
			for (;;) {
				const at = indexOfChars(foldedChars, termChars, offset);
				if (at < 0) {
					break;
				}
				for (let k = at; k < Math.min(foldedChars.length, at + termChars.length); k++) {
					on[map[k] as number] = true;
				}
				offset = at + 1;
			}
		}
		let out = "";
		let open = false;
		for (let i = 0; i < chars.length; i++) {
			if (on[i] && !open) {
				out += "<mark>";
				open = true;
			}
			if (!on[i] && open) {
				out += "</mark>";
				open = false;
			}
			out += escapeHtml(chars[i] as string);
		}
		return out + (open ? "</mark>" : "");
	}

	/**
	 * `snippet()` `:422-462`: a short highlighted excerpt of the first matching line (tags or another
	 * field), with the key in its own span; `''` when nothing but the name matched.
	 */
	async snippet(id: number, terms: readonly string[]): Promise<string> {
		const found = await this.rows("SELECT name_f, tags_f, other FROM search_docs WHERE item_id = ?", [id]);
		const r = found[0];
		if (r === undefined) {
			return "";
		}
		const lines: string[] = [];
		const tagRows = await this.rows(
			"SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.sort_key, t.id",
			[id],
		);
		const tags = tagRows.map((row) => String(row.name)).join(", ");
		if (tags !== "") {
			lines.push(`Tags: ${tags}`);
		}
		for (const line of String(r.other).split("\n")) {
			if (line !== "") {
				lines.push(line);
			}
		}
		const nameF = String(r.name_f ?? "");
		for (const term of terms) {
			if (nameF.includes(term)) {
				continue;
			}
			for (const line of lines) {
				const at = line.indexOf(": ");
				const label = at < 0 ? line : line.slice(0, at);
				const value = at < 0 ? "" : line.slice(at + 2);
				const valueChars = Array.from(value);
				const foldedValue = Array.from(fold(value));
				const termChars = Array.from(term);
				const pos = indexOfChars(foldedValue, termChars, 0);
				if (pos < 0) {
					continue;
				}
				const from = Math.max(0, pos - 24);
				const cut = valueChars.slice(from, from + 72).join("");
				const more = from + 72 < valueChars.length ? "…" : "";
				return `${'<span class="snip-k">'}${escapeHtml(label)}</span> ${from > 0 ? "…" : ""}${SearchIndex.highlight(cut, terms)}${more}`;
			}
		}
		return "";
	}

	private async rows(sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
		return this.sql.all(statement(sql, params));
	}
}

/** `"<p>"*`: an FTS5 query term, quoted with a prefix star. */
const ftsTerm = (part: string): string => `"${part.replace(/"/g, '""')}"*`;

/** `mb_strpos()` over character arrays; -1 when absent. */
const indexOfChars = (haystack: readonly string[], needle: readonly string[], from: number): number => {
	if (needle.length === 0) {
		return -1;
	}
	for (let i = from; i + needle.length <= haystack.length; i++) {
		let match = true;
		for (let k = 0; k < needle.length; k++) {
			if (haystack[i + k] !== needle[k]) {
				match = false;
				break;
			}
		}
		if (match) {
			return i;
		}
	}
	return -1;
};

/** `SearchIndex::e()` `:464-467`: `htmlspecialchars(ENT_QUOTES|ENT_SUBSTITUTE,'UTF-8')`. */
const escapeHtml = (text: string): string => {
	let safe = "";
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		safe += code >= 0xd800 && code <= 0xdfff ? "\uFFFD" : ch;
	}
	return safe.replace(
		/[&<>"']/g,
		(ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[ch] ?? ch,
	);
};
