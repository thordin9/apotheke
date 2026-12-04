// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The list's filters and sorts (plan §5 S2.2b): `modules/Catalog/ListFilters.php`, all 110 lines of
// it, which is pure — no database, no clock, no settings except the default sort its caller passes.
//
// The four choice filters are `DEFS` and the six sorts are `SORTS`, in v3's order, because the page
// prints both tables in array order: a reordered `DEFS` moves the five `<select>`s in the filter
// sheet, and the capture is what says so.
//
// `from()` is where v3's `(string)` casts live: a value that is not a string (a `loc[]=1` array) is
// not a filter, an unknown option is not a filter, and a `tag` that is not all digits is not a
// filter. Nothing here throws on bad input — the page has to render for a URL a crawler made up.

/** `SORTS` `:16`: id => label, in the order the sort `<select>` prints them. */
export const SORTS: ReadonlyArray<readonly [string, string]> = [
	["recent", "Recently added"],
	["name", "Name"],
	["location", "Location"],
	["category", "Category"],
	["qty", "Quantity"],
	["value", "Value (highest first)"],
];

/** One choice filter's definition, the shape `DEFS` `:23-28` gives it. */
export interface FilterDef {
	readonly label: string;
	readonly all: string;
	/** value => label, in print order. */
	readonly opts: ReadonlyArray<readonly [string, string]>;
	readonly icon: string;
	readonly class: string;
	readonly what: string;
}

/** `DEFS` `:23-28`: stock, expiry, favourites and lending, in that order. */
export const DEFS: ReadonlyArray<readonly [string, FilterDef]> = [
	[
		"stock",
		{
			label: "Stock",
			all: "All items",
			opts: [["low", "Running low"]],
			icon: "alert",
			class: "chip-low",
			what: "running-low filter",
		},
	],
	[
		"exp",
		{
			label: "Expiry / warranty",
			all: "All items",
			opts: [
				["soon", "Expiring soon"],
				["expired", "Expired"],
			],
			icon: "clock",
			class: "chip-exp",
			what: "expiry filter",
		},
	],
	[
		"fav",
		{
			label: "Favourites",
			all: "All items",
			opts: [["1", "Favourites only"]],
			icon: "star",
			class: "chip-fav",
			what: "favourites filter",
		},
	],
	[
		"lend",
		{
			label: "Lending",
			all: "All items",
			opts: [
				["out", "Lent out"],
				["overdue", "Overdue"],
			],
			icon: "handoff",
			class: "chip-lend",
			what: "lending filter",
		},
	],
];

/** Every filter key, in the order `norm()` fills them: loc, cat, tag, then `DEFS`. */
export const FILTER_KEYS: readonly string[] = ["loc", "cat", "tag", ...DEFS.map(([key]) => key)];

/** A filter set: every key present, an empty string meaning "not filtered". */
export type Filters = Readonly<Record<string, string>>;

/** Every value a query carries for `name`, as PHP's `$get[$name]` sees it. */
const raw = (src: URLSearchParams, name: string): string | null => {
	const all = src.getAll(name);
	// PHP's `$get['loc']` is an ARRAY when the query repeats the key, and every cast below turns a
	// non-string into `''`. URLSearchParams cannot tell `loc=1&loc=2` from a one-element list, and
	// both read as "not a filter" here, which is what the PHP side answers for the array case.
	if (all.length === 0 || all.length > 1) {
		return null;
	}
	return all[0] ?? null;
};

/** `'' = all, 'none' = unassigned, digits = id` — `value()` `:104-109`. */
export const value = (v: string | null): string => {
	if (v === null) {
		return "";
	}
	return v === "none" || /^\d+$/.test(v) ? v : "";
};

/** `from()` `:36-46`: every filter from a query, unknown values becoming `''`. */
export const from = (src: URLSearchParams): Filters => {
	const tag = raw(src, "tag");
	const f: Record<string, string> = {
		loc: value(raw(src, "loc")),
		cat: value(raw(src, "cat")),
		tag: tag !== null && /^\d+$/.test(tag) ? tag : "",
	};
	for (const [key, def] of DEFS) {
		const v = raw(src, key) ?? "";
		f[key] = def.opts.some(([option]) => option === v) ? v : "";
	}
	return f;
};

/** `norm()` `:52-55`: the same set with every key present. */
export const norm = (f: Filters): Filters => {
	const out: Record<string, string> = {};
	for (const key of FILTER_KEYS) {
		out[key] = f[key] ?? "";
	}
	return out;
};

/** `active()` `:58-67`: whether any filter is set (the sort is not a filter). */
export const active = (f: Filters): boolean => Object.values(norm(f)).some((v) => v !== "");

/**
 * `activeCount()` `:70-73`: the filters set, plus one when the sort is not the default — the number
 * the filter button's badge prints.
 */
export const activeCount = (f: Filters, sort: string, defaultSort: string): number =>
	Object.values(norm(f)).filter((v) => v !== "").length +
	(sort !== defaultSort && SORTS.some(([k]) => k === sort) ? 1 : 0);

const defined = (pairs: ReadonlyArray<readonly [string, string]>): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [k, v] of pairs) {
		if (v !== "") {
			out[k] = v;
		}
	}
	return out;
};

/**
 * `query()` `:81-84`: the query-string parameters of a list URL, empty values and the default sort
 * dropped, in PHP's array order (q, then the filters in `norm()` order, then sort).
 */
export const query = (
	q: string,
	f: Filters,
	sort: string,
	defaultSort: string,
	keys: readonly string[] = FILTER_KEYS,
): ReadonlyArray<readonly [string, string]> => {
	const n = norm(f);
	const pairs: Array<readonly [string, string]> = [["q", q]];
	for (const key of keys) {
		pairs.push([key, n[key] ?? ""]);
	}
	pairs.push(["sort", sort === defaultSort ? "" : sort]);
	return Object.entries(defined(pairs));
};

/** `http_build_query()` for the parameters above: PHP's `urlencode` is RFC 3986 minus `~`. */
export const buildQuery = (pairs: ReadonlyArray<readonly [string, string]>): string =>
	pairs.map(([k, v]) => `${phpUrlencode(k)}=${phpUrlencode(v)}`).join("&");

/** `urlencode()`: spaces as `+`, everything outside `[A-Za-z0-9_.-]` percent-encoded. */
export const phpUrlencode = (text: string): string => {
	let out = "";
	for (const byte of new TextEncoder().encode(text)) {
		const ch = String.fromCharCode(byte);
		if (/[A-Za-z0-9_.-]/.test(ch)) {
			out += ch;
		} else if (ch === " ") {
			out += "+";
		} else {
			out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
		}
	}
	return out;
};

/** `savedQuery()` `:91-96`: one normalised query string, the form a saved filter stores. */
export const savedQuery = (
	src: URLSearchParams,
	defaultSort: string,
	cleanLine: (raw: string, max: number) => string,
): string =>
	buildQuery(
		query(cleanLine(raw(src, "q") ?? "", 200), from(src), sort(raw(src, "sort"), defaultSort), defaultSort),
	);

/** `sort()` `:98-101`: a known sort, else the default. */
export const sort = (v: string | null, defaultSort: string): string =>
	v !== null && SORTS.some(([key]) => key === v) ? v : defaultSort;
