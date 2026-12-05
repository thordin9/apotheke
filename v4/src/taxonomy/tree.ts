// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `LocationTree::order()` (`modules/Taxonomy/LocationTree.php:26-68`) — the location tree in the shape
// every reader of `TaxonomyRepository::all('location')` gets: depth-first, siblings in the order the
// caller's `ORDER BY sort_key, id` gave them, with `depth`, `path` ("Garage › Shelf 2") and `total`
// (the row's own item count plus every descendant's).
//
// Pure: rows in, rows out. The two edge cases are v3's and are kept rather than tidied: a row whose
// parent is missing (or is itself) becomes a root, and a row reachable only through a cycle is emitted
// as a top-level entry after the walk, which is why the second loop exists.
//
// `optionLabel()` is ported at S2.2e-2, and this line is the correction rather than the deletion of
// the earlier one: until the item form's picker existed, no page v4 drew printed it (D374 said port
// what a reader reads); `ItemView::picker()` `:591` reads it, so it is below.

/** The path separator: `LocationTree::SEP`. */
export const SEP = " › ";

/** One taxonomy row as the repository's read answers it. */
export interface TaxonomyRow {
	readonly id: number;
	readonly name: string;
	readonly is_default: number;
	readonly n: number;
	readonly parent_id: number | null;
}

/** One row with its place in the tree: `LocationTree::order()`'s output. */
export interface TreeRow extends TaxonomyRow {
	readonly depth: number;
	readonly path: string;
	readonly total: number;
}

/**
 * `:26-68`: order rows depth-first and add `depth`, `path` and `total`. The PHP `$seen` map is what
 * stops a cycle from recursing forever; `$kids[-id]` in the tail loop keeps a cycle's members from
 * being grouped with a real parent.
 */
export const orderTree = (rows: readonly TaxonomyRow[]): TreeRow[] => {
	const ids = new Set<number>();
	for (const row of rows) {
		ids.add(row.id);
	}
	const kids = new Map<number, TaxonomyRow[]>();
	for (const row of rows) {
		// `:34`: a parent that is missing, or the row itself, makes the row a root.
		const parent =
			row.parent_id !== null && ids.has(row.parent_id) && row.parent_id !== row.id ? row.parent_id : 0;
		const list = kids.get(parent);
		if (list === undefined) {
			kids.set(parent, [row]);
		} else {
			list.push(row);
		}
	}
	const out: TreeRow[] = [];
	const seen = new Set<number>();
	const walk = (pid: number, depth: number, prefix: string): number => {
		let sum = 0;
		for (const row of kids.get(pid) ?? []) {
			if (seen.has(row.id)) {
				continue;
			}
			seen.add(row.id);
			const at = out.length;
			out.push({
				id: row.id,
				name: row.name,
				is_default: row.is_default,
				n: row.n,
				parent_id: pid > 0 ? pid : null,
				depth,
				path: prefix + row.name,
				total: 0,
			});
			// `:51-52`: the children walk with this row's path and the row's total is its own count plus
			// theirs — assigned after the walk because the walk fills the array it is reading from.
			const total = row.n + walk(row.id, depth + 1, prefix + row.name + SEP);
			out[at] = { ...(out[at] as TreeRow), total };
			sum += total;
		}

		return sum;
	};
	walk(0, 0, "");
	// `:59-65`: rows reachable only through a cycle are shown as top-level entries.
	for (const row of rows) {
		if (seen.has(row.id)) {
			continue;
		}
		kids.set(-row.id, [row]);
		walk(-row.id, 0, "");
	}

	return out;
};

/**
 * `LocationTree::optionLabel()` `:75-80`: a `<select>` option's label — three no-break spaces per
 * level and an arrow for a sub-entry, then the name.
 *
 * Ported at S2.2e-2: until then nothing v4 drew printed it (the Manage pages print their own list),
 * and the item form's picker is its first reader — `ItemView::picker()` `:591`. The comment above
 * that said it was deliberately unported is now false, which is the reason this note exists.
 */
export const optionLabel = (row: { readonly depth?: number; readonly name: string }): string => {
	const depth = row.depth ?? 0;
	return (depth > 0 ? "\u00A0\u00A0\u00A0".repeat(depth) + "\u21B3 " : "") + row.name;
};
