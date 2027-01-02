// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The list page, its cards and chips, and the overview (plan §5 S2.2b): `modules/Catalog/Views/
// ListView.php`, 663 lines, of which this file ports the list's part — `itemNoun()` `:47`,
// `statsBrief()` `:52`, `countText()` `:57`, `fixedNote()` `:65`, `bulkToast()` `:74`, `money()` `:84`,
// `chip()` `:98`, `card()` `:109`, `cards()` `:144`, `favButton()` `:150`, `recent()` `:158`,
// `expiryBadge()` `:175`, `lendBadge()` `:188`, `activeChips()` `:209`, `svgBars()` `:265`,
// `hbars()` `:299`, `statsBody()` `:323`, `statsSection()` `:377`, `newItemHref()` `:390`,
// `filterSelect()` `:400`, `savedChips()` `:424`, `bulkBar()` `:444`, `page()` `:491-611` and
// `savedFiltersPage()` `:613-661` — the last one added by S2.2c, the slice that gave `/filters` a page.
//
// The whitespace is the point (§4 rule 1). Every string below is what PHP prints, including the
// artifacts its `?>` leaves behind: a closing tag swallows exactly one newline, so a `<?php … ?>` or
// `<?= … ?>` line that stands on its own prints its leading spaces and then the next line's leading
// spaces, with no newline between them — which is why the filter `<select>`s sit twenty spaces apart
// in the middle of one output line. `test/http/list.spec.ts` compares every byte against the capture,
// so this is measured rather than argued.
//
// Every value is escaped exactly once, where v3 escapes it: `e()` is `Page::e()`, and the two places
// that print already-escaped HTML (a card's `hl`, a snippet, an icon) do not escape it again.

import { e } from "../html/escape";
import { icon } from "../html/icons";
import { type MenuViewer, menu } from "../html/menu";
import { brandLogo, type PageSettings, pageEnd, pageStart } from "../html/page";
import { mediaKey } from "../media/serve";
import type { Kind } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";
import type { Calendar } from "./calendar";
import {
	active,
	activeCount,
	buildQuery,
	DEFS,
	FILTER_KEYS,
	type Filters,
	norm,
	query,
	SORTS,
} from "./filters";
import type { Brief, ItemRow, SearchResult } from "./item-list";
import type { Bar, SeriesPoint, Stats, Totals, ValueReport } from "./stats";

/** The settings the list's bytes are a function of — `CatalogController::view()` `:76-88`. */
export interface ListSettings {
	readonly defaultSort: string;
	readonly listView: string;
	readonly currency: string;
	readonly currencyPosition: string;
	readonly moneyFormat: string;
	readonly appName: string;
}

/**
 * One saved filter, as the chips render it. The type is the repository's (`catalog/saved-filters.ts`,
 * `SavedFilters` `:23`): the page renders what `all()` answers, so there is one definition.
 */
import type { SavedFilter } from "./saved-filters";

export type { SavedFilter };

/** One row of the "Recently viewed" strip. */
export interface RecentItem {
	readonly id: number;
	readonly name: string;
	readonly image: string | null;
	readonly favourite: number;
}

/** One `(id, n)` tag with its count, as `TagRepository::inUse()` answers it. */
export interface TagCount {
	readonly id: number;
	readonly name: string;
	readonly n: number;
}

/** Everything `page()` needs, in v3's own argument order. */
export interface PageArgs {
	readonly q: string;
	readonly rawQ: string;
	readonly f: Filters;
	readonly sort: string;
	readonly res: SearchResult;
	readonly locs: readonly TreeRow[];
	readonly cats: readonly TreeRow[];
	readonly brief: Brief;
	readonly stats: Stats;
	readonly tags: readonly TagCount[];
	readonly nFav: number;
	readonly saved: readonly SavedFilter[];
	readonly recent: readonly RecentItem[];
	readonly toast: string | null;
	readonly statsOpen: boolean;
	readonly select: boolean;
	readonly all: boolean;
}

const KIND_LABEL: Readonly<Record<Kind, { one: string; Many: string; none: string; param: string }>> = {
	location: { one: "location", Many: "Locations", none: "No location", param: "loc" },
	category: { one: "category", Many: "Categories", none: "No category", param: "cat" },
};

/** `LocationTree::optionLabel()` `:74-80`: `depth` groups of three no-break spaces, then `↳ `. */
export const optionLabel = (row: { readonly name: string; readonly depth: number }): string =>
	(row.depth > 0 ? "\u00A0\u00A0\u00A0".repeat(row.depth) + "↳ " : "") + row.name;

/** `number_format($n)`: thousands separated by `,`. */
const numberFormat = (n: number): string => {
	const whole = Math.trunc(n);
	const sign = whole < 0 ? "-" : "";
	return sign + String(Math.abs(whole)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

/**
 * PHP's default float printing (`precision = 14`) — `3` for `3.0`, `2.9111111111111` for
 * `min(3, 8.7333…/3)`. `String(x)` would print 17 significant digits and change the page's bytes.
 */
export const phpNum = (value: number): string => {
	if (Number.isInteger(value)) {
		return String(value);
	}
	const text = value.toPrecision(14);
	return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
};

/** `round($v, $places)`, printed as PHP prints a float. */
const round = (value: number, places: number): number => {
	const factor = 10 ** places;
	// PHP rounds halves away from zero; `Math.round` rounds them up, which differs only below zero.
	return (Math.sign(value) * Math.round(Math.abs(value) * factor + Number.EPSILON)) / factor;
};

/** `ListView`, over the request's settings and page shell. */
export class ListView {
	constructor(
		private readonly settings: ListSettings,
		private readonly shell: PageSettings,
		private readonly viewer: MenuViewer | null,
		private readonly calendar: Calendar,
		private readonly version: string,
	) {}

	/** `itemNoun()` `:47`: `1 item`, `2 items`. */
	static itemNoun(n: number): string {
		return `${n} item${n === 1 ? "" : "s"}`;
	}

	/** `statsBrief()` `:52`: `6 items · 14 pcs`. */
	static statsBrief(items: number, qty: number): string {
		return `${ListView.itemNoun(items)} · ${qty} pc${qty === 1 ? "" : "s"}`;
	}

	/** `countText()` `:57`: the count line's text. */
	static countText(total: number, filtered: boolean): string {
		const s = ListView.itemNoun(total);
		return filtered ? `${s} found` : s;
	}

	/** `fixedNote()` `:65`: `· showing “drill” for “drlil”`, or `''`. */
	static fixedNote(fixed: Readonly<Record<string, string>>): string {
		const entries = Object.entries(fixed);
		if (entries.length === 0) {
			return "";
		}
		return ` · showing ${entries.map(([from, to]) => `“${to}” for “${from}”`).join(", ")}`;
	}

	/** `bulkToast()` `:74`: the sentence a bulk action's `?bulk_done=` prints. */
	static bulkToast(n: number, action: string): string {
		const s = ListView.itemNoun(n);
		switch (action) {
			case "move":
				return `Moved ${s}`;
			case "category":
				return `Set the category of ${s}`;
			case "tag_add":
				return `Tagged ${s}`;
			case "tag_remove":
				return `Removed the tag from ${s}`;
			case "delete":
				return `Deleted ${s}`;
			default:
				return `Updated ${s}`;
		}
	}

	/** `money()` `:84`: cents as the `money_format`/`currency_position` settings say. */
	money(cents: number | null): string {
		if (cents === null) {
			return "";
		}
		const [decimal, thousands] =
			this.settings.moneyFormat === "de"
				? [",", "."]
				: this.settings.moneyFormat === "fr"
					? [",", "\u202F"]
					: this.settings.moneyFormat === "ch"
						? [".", "’"]
						: this.settings.moneyFormat === "plain"
							? [".", ""]
							: [".", ","];
		const n = numberFormat2(cents / 100, decimal, thousands);
		const c = this.settings.currency;
		return this.settings.currencyPosition === "before" ? `${c} ${n}` : `${n} ${c}`;
	}

	/** `chip()` `:98`: one location or category chip linking to the filtered list. */
	chip(kind: Kind, id: number | null, name: string): string {
		const t = KIND_LABEL[kind];
		if (id === null) {
			return "";
		}
		return `<a class="chip chip-${kind}" href="/?${t.param}=${id}" data-${t.param}="${id}">${e(name)}</a>`;
	}

	/** `card()` `:109`: one item card. */
	card(it: ItemRow, select = false, checked = false): string {
		const id = it.id;
		const image = typeof it.image === "string" ? it.image : null;
		const img =
			image !== null && mediaKey("thumb", image) !== null
				? `<img src="/media/thumb/${e(image)}" alt="" loading="lazy" decoding="async">`
				: `<span class="ph">${icon("box")}</span>`;
		const locId = it.location_id;
		const catId = it.category_id;
		let chips = this.chip("location", locId, it.location) + this.chip("category", catId, it.category);
		if (chips === "") {
			chips = '<span class="chip chip-muted">No location</span>';
		}
		const q = it.quantity;
		const min = it.min_qty;
		const name = it.name;
		return (
			`<article class="card${min !== null && q <= min ? " is-low" : ""}${select ? " selectable" : ""}" data-id="${id}"${min !== null ? ` data-min="${min}"` : ""}>` +
			(select
				? `<label class="sel"><input type="checkbox" class="selbox" name="ids[]" value="${id}" form="bulkform"${checked ? " checked" : ""} aria-label="Select ${e(name)}"><span class="selmark" aria-hidden="true">${icon("check")}</span></label>`
				: "") +
			`<a class="card-img" href="/item/${id}" aria-label="${e(name)}">${img}</a>` +
			(select ? "" : this.favButton(id, name, it.favourite !== 0, "/")) +
			'<div class="card-body">' +
			`<a class="card-title" href="/item/${id}">${it.hl !== undefined ? it.hl : e(name)}</a>` +
			(it.snip !== undefined && it.snip !== "" ? `<p class="snip">${it.snip}</p>` : "") +
			`<div class="chips">${chips}</div>` +
			(min !== null ? `<span class="lowbadge" role="status">${icon("alert")} Running low</span>` : "") +
			this.lendBadge(it) +
			this.expiryBadge(it) +
			`<div class="qty" data-id="${id}">` +
			`<button type="button" class="qbtn" data-delta="-1" aria-label="Decrease"${q <= 0 ? " disabled" : ""}>${icon("minus")}</button>` +
			`<output class="qval">${q}</output>` +
			`<button type="button" class="qbtn" data-delta="1" aria-label="Increase">${icon("plus")}</button>` +
			"</div></div></article>"
		);
	}

	/** `cards()` `:144`. */
	cards(items: readonly ItemRow[], select = false, checked = false): string {
		return items.map((it) => this.card(it, select, checked)).join("");
	}

	/** `favButton()` `:150`: the star toggle, a small POST form so it works without JavaScript. */
	favButton(id: number, name: string, on: boolean, back: string): string {
		return (
			`<form class="favf" method="post" action="/item/${id}/fav"><input type="hidden" name="csrf" value="${e(this.shell.csrf)}">` +
			`<input type="hidden" name="on" value="${on ? "0" : "1"}"><input type="hidden" name="back" value="${e(back)}">` +
			`<button class="favbtn" aria-pressed="${on ? "true" : "false"}" aria-label="Favourite: ${e(name)}" title="Favourite">${icon("star")}</button></form>`
		);
	}

	/** `recent()` `:158`: the "Recently viewed" strip, `''` when there is nothing to show. */
	recent(items: readonly RecentItem[]): string {
		if (items.length === 0) {
			return "";
		}
		let out =
			`<section class="recent" id="recent" aria-labelledby="recent-h"><div class="recent-head"><h2 id="recent-h">${icon("history")} Recently viewed</h2>` +
			`<form method="post" action="/recent/clear"><input type="hidden" name="csrf" value="${e(this.shell.csrf)}"><button class="btn btn-ghost btn-sm" id="recent-clear">Clear</button></form></div><ol class="recent-row">`;
		for (const it of items) {
			const img =
				it.image !== null && mediaKey("thumb", it.image) !== null
					? `<img src="/media/thumb/${e(it.image)}" alt="" loading="lazy" decoding="async">`
					: `<span class="ph">${icon("box")}</span>`;
			out +=
				`<li><a href="/item/${it.id}" class="recent-it">${img}<span>${e(it.name)}</span>` +
				(it.favourite !== 0 ? `<b class="recent-fav" aria-label="Favourite">${icon("star")}</b>` : "") +
				"</a></li>";
		}
		return `${out}</ol></section>`;
	}

	/** `expiryBadge()` `:175`: `Expired` / `Expires in 5 days`, or `''`. */
	private expiryBadge(it: ItemRow): string {
		const state = this.calendar.expiryState(it.expires_on);
		if (state === "") {
			return "";
		}
		const n = this.calendar.days(it.expires_on as string);
		const text =
			state === "expired"
				? "Expired"
				: n === 0
					? "Expires today"
					: `Expires in ${n} day${n === 1 ? "" : "s"}`;
		return `<span class="expbadge is-${state}">${icon(state === "expired" ? "alert" : "clock")} ${text}</span>`;
	}

	/** `lendBadge()` `:188`: `Lent · Bob` / `Overdue · Bob`, or `''`. */
	private lendBadge(it: ItemRow): string {
		if (it.lent_to === null) {
			return "";
		}
		const late = this.calendar.isOverdue(it.lent_to, it.lent_due);
		return (
			`<span class="lendbadge${late ? " is-overdue" : ""}">${icon(late ? "alert" : "handoff")} ` +
			`${late ? "Overdue" : "Lent"} · ${e(it.lent_to)}</span>`
		);
	}

	/**
	 * `activeChips()` `:209`: a removable chip per active filter linking to the list without it, plus
	 * "Clear all". `rawQ` is the request's `q` as given — v3 reads `$_GET['q']` here, not the cleaned
	 * one, which is why a query with a newline keeps it in the chip's href.
	 */
	activeChips(
		f: Filters,
		sort: string,
		locs: readonly TreeRow[],
		cats: readonly TreeRow[],
		tags: readonly TagCount[],
		rawQ: string,
	): string {
		const n = norm(f);
		const name = (kind: Kind, list: readonly TreeRow[], v: string): string => {
			if (v === "none") {
				return KIND_LABEL[kind].none;
			}
			for (const row of list) {
				if (String(row.id) === v) {
					return row.path;
				}
			}
			return "?";
		};
		const base = query(rawQ, n, sort, this.settings.defaultSort);
		const href = (drop: string): string => {
			const kept = base.filter(([key]) => key !== drop);
			return `/${kept.length > 0 ? `?${buildQuery(kept)}` : ""}`;
		};
		let out = "";
		if (n.loc !== "") {
			out += `<a class="achip chip-location" href="${e(href("loc"))}" data-clear="loc" aria-label="Remove location filter">${icon("pin")}<span>${e(name("location", locs, n.loc as string))}</span>${icon("x")}</a>`;
		}
		if (n.cat !== "") {
			out += `<a class="achip chip-category" href="${e(href("cat"))}" data-clear="cat" aria-label="Remove category filter">${icon("tag")}<span>${e(name("category", cats, n.cat as string))}</span>${icon("x")}</a>`;
		}
		if (n.tag !== "") {
			let tagName = "?";
			for (const t of tags) {
				if (String(t.id) === n.tag) {
					tagName = t.name;
				}
			}
			out += `<a class="achip chip-tagf" href="${e(href("tag"))}" data-clear="tag" aria-label="Remove tag filter">#<span>${e(tagName)}</span>${icon("x")}</a>`;
		}
		for (const [key, def] of DEFS) {
			const v = n[key] as string;
			if (v === "") {
				continue;
			}
			out +=
				`<a class="achip ${def.class}" href="${e(href(key))}" data-clear="${key}" aria-label="Remove ${e(def.what)}">` +
				`${icon(def.icon)}<span>${e(def.opts.find(([option]) => option === v)?.[1] ?? "")}</span>${icon("x")}</a>`;
		}
		if (sort !== this.settings.defaultSort && SORTS.some(([key]) => key === sort)) {
			out += `<a class="achip" href="${e(href("sort"))}" data-clear="sort" aria-label="Reset sort">Sort: ${e(SORTS.find(([key]) => key === sort)?.[1] ?? "")}${icon("x")}</a>`;
		}
		if (out !== "") {
			out += '<a class="achip achip-clear" href="/" data-clear="all">Clear all</a>';
		}
		return out;
	}

	/** `svgBars()` `:265`: the "items added" chart, as inline SVG. */
	private static svgBars(series: readonly SeriesPoint[], label: string): string {
		const W = 320;
		const H = 84;
		const n = Math.max(1, series.length);
		const max = Math.max(1, ...(series.length > 0 ? series : [{ n: 0 }]).map((p) => p.n));
		const gap = n > 20 ? 2 : 6;
		const bw = (W - gap * (n - 1)) / n;
		let out = `<div class="chart-wrap"><svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${e(label)}">`;
		for (const g of [0.5, 1]) {
			const y = phpNum(round(H - (H - 4) * g, 1));
			out += `<line class="grid" vector-effect="non-scaling-stroke" x1="0" x2="${W}" y1="${y}" y2="${y}"/>`;
		}
		series.forEach((p, i) => {
			const x = phpNum(round(i * (bw + gap), 2));
			const h = p.n > 0 ? Math.max(3, round((H - 4) * (p.n / max), 1)) : 1.5;
			out +=
				`<rect class="${p.n > 0 ? "bar" : "bar bar-zero"}" x="${x}" y="${phpNum(round(H - h, 1))}" width="${phpNum(round(bw, 2))}" height="${phpNum(h)}" rx="${phpNum(Math.min(3, bw / 3))}">` +
				`<title>${e(p.label)}: ${p.n}</title></rect>`;
		});
		out += '</svg><div class="chart-axis" aria-hidden="true">';
		const ticks: number[] =
			n > 12
				? [0, Math.floor((n - 1) / 2), n - 1]
				: Array.from({ length: n }, (_, i) => i).filter((i) => i % (n > 6 ? 2 : 1) === 0);
		for (const i of ticks) {
			const anchor = i === 0 ? "start" : i === n - 1 && n > 12 ? "end" : "middle";
			out += `<span class="ax ax-${anchor}">${e(series[i]?.label ?? "")}</span>`;
		}
		return `${out}</div></div>`;
	}

	/** `hbars()` `:299`: horizontal "top N" bars, labels filtering the list by `param`. */
	private static hbars(
		rows: readonly Bar[],
		param: string,
		empty: string,
		fmt?: (v: number) => string,
	): string {
		const format = fmt ?? ((v: number): string => String(v));
		if (rows.length === 0) {
			return `<p class="st-empty">${e(empty)}</p>`;
		}
		const max = Math.max(1, ...rows.map((r) => r.n));
		let out = '<ul class="hbars">';
		for (const r of rows) {
			const pct = round((100 * r.n) / max, 1);
			const name = e(r.name);
			const label =
				r.id !== null
					? `<a href="/?${param}=${e(String(r.id))}" data-${param}="${e(String(r.id))}">${name}</a>`
					: `<span>${name}</span>`;
			out +=
				`<li class="${r.other === true || r.id === "none" ? "muted" : ""}"><span class="hb-name">${label}</span>` +
				`<svg class="hb-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect class="hb-track" width="100" height="10" rx="5"/><rect class="hb-fill" width="${phpNum(Math.max(2, pct))}" height="10" rx="5"/></svg>` +
				`<span class="hb-n">${e(format(r.n))}</span></li>`;
		}
		return `${out}</ul>`;
	}

	/** `statsBody()` `:323`: the overview's body, and what `GET /stats` answers on its own. */
	async statsBody(stats: Stats): Promise<string> {
		const t: Totals = await stats.totals();
		const tiles: ReadonlyArray<readonly [string, number]> = [
			["Items", t.items],
			["Total qty", t.qty],
			["Locations", t.locations],
			["Categories", t.categories],
			["This week", t.week],
			["This month", t.month],
		];
		let out = '<div class="tiles">';
		for (const [key, value] of tiles) {
			out += `<div class="tile"><b>${numberFormat(value)}</b><span>${e(key)}</span></div>`;
		}
		out += `<a class="tile tile-link tile-low${t.low > 0 ? " has-low" : ""}" href="/?stock=low" data-fk="stock" data-fv="low"><b>${numberFormat(t.low)}</b><span>Running low</span></a>`;
		out += `<a class="tile tile-link tile-exp${t.expiring > 0 ? " has-exp" : ""}" href="/?exp=soon" data-fk="exp" data-fv="soon" id="tile-expiring"><b>${numberFormat(t.expiring)}</b><span>Expiring soon</span></a>`;
		out += `<a class="tile tile-link tile-expired${t.expired > 0 ? " has-expired" : ""}" href="/?exp=expired" data-fk="exp" data-fv="expired" id="tile-expired"><b>${numberFormat(t.expired)}</b><span>Expired</span></a>`;
		out += "</div>";
		const days = await stats.addedSeries("day");
		const months = await stats.addedSeries("month");
		const busy = (s: readonly SeriesPoint[]): number => s.filter((p) => p.n > 0).length;
		if (busy(months) < 2 && busy(days) < 2) {
			out +=
				'<section class="st-card st-wide" id="st-added"><div class="st-head"><h3>Items added</h3></div><p class="st-empty" id="chart-few">' +
				"The chart appears once items have been added on more than one day.</p></section>";
		} else {
			out +=
				'<section class="st-card st-wide" id="st-added">' +
				'<input type="radio" class="vh" name="strange" id="rg-d" value="d" checked><input type="radio" class="vh" name="strange" id="rg-m" value="m">' +
				'<div class="st-head"><h3>Items added</h3>' +
				'<div class="seg" role="group" aria-label="Range"><label for="rg-d">30 days</label><label for="rg-m">12 months</label></div></div>' +
				`<div class="chart-d">${ListView.svgBars(days, "Items added per day, last 30 days")}<p class="st-sub">${days.reduce((s, p) => s + p.n, 0)} in the last 30 days · peak ${Math.max(...days.map((p) => p.n))}/day</p></div>` +
				`<div class="chart-m">${ListView.svgBars(months, "Items added per month, last 12 months")}<p class="st-sub">${months.reduce((s, p) => s + p.n, 0)} in the last 12 months · peak ${Math.max(...months.map((p) => p.n))}/month</p></div>` +
				"</section>";
		}
		const val: ValueReport = await stats.value(5);
		if (val.priced > 0) {
			const money = (c: number): string => this.money(c);
			out +=
				'<section class="st-card st-wide st-value" id="st-value"><div class="st-head"><h3>Value</h3>' +
				'<a class="st-link" href="/?sort=value">Most valuable</a></div>' +
				`<p class="st-total"><b id="value-total">${e(this.money(val.total))}</b> <span class="st-sub">total purchase price of ` +
				`${ListView.itemNoun(val.priced)} with a price</span></p>` +
				`<div class="st-value-grid"><div><h4>By location</h4>${ListView.hbars(val.by_location, "loc", "No prices yet.", money)}</div>` +
				`<div><h4>By category</h4>${ListView.hbars(val.by_category, "cat", "No prices yet.", money)}</div></div></section>`;
		}
		for (const kind of ["location", "category"] as const) {
			const k = KIND_LABEL[kind];
			out +=
				`<section class="st-card st-${kind}"><div class="st-head"><h3>By ${e(k.one)}</h3><a class="st-link" href="/${kind === "location" ? "locations" : "categories"}">All</a></div>` +
				ListView.hbars(await stats.by(kind, 5), k.param, "No items yet.") +
				(kind === "location" && (await stats.locationsNested())
					? '<p class="st-sub" id="st-rollup">Top-level locations, counting everything inside them</p>'
					: "") +
				"</section>";
		}
		return out;
	}

	/** `statsSection()` `:377`: the `<details>` wrapper, which renders nothing for an empty catalog. */
	private async statsSection(brief: Brief, stats: Stats, open: boolean): Promise<string> {
		if (brief.items === 0) {
			return "";
		}
		return (
			`<details class="stats-box" id="stats"${open ? " open" : ""} data-loaded="${open ? "1" : "0"}">` +
			`<summary><span class="st-title">${icon("chart")} Overview</span><span class="st-mini">` +
			`${e(ListView.statsBrief(brief.items, brief.qty))}</span><span class="chev" aria-hidden="true"></span></summary>` +
			`<div class="stats-body" id="stats-body">${open ? await this.statsBody(stats) : '<p class="st-sub">Loading…</p>'}</div>` +
			"</details>"
		);
	}

	/** `newItemHref()` `:390`: `/new` carrying the location and category filters. */
	private static newItemHref(f: Filters): string {
		const pairs: Array<readonly [string, string]> = [];
		for (const key of ["loc", "cat"]) {
			const v = f[key] ?? "";
			if (/^\d+$/.test(v)) {
				pairs.push([key, v]);
			}
		}
		return `/new${pairs.length > 0 ? `?${buildQuery(pairs)}` : ""}`;
	}

	/** `filterSelect()` `:400`: one `<select>` of the filter sheet, with counts. */
	private static filterSelect(kind: Kind, list: readonly TreeRow[], cur: string, none: number): string {
		const t = KIND_LABEL[kind];
		let out =
			`<label class="field"><span>${e(kind === "location" ? "Location" : "Category")}</span><select name="${t.param}" id="${t.param}">` +
			`<option value="">All ${e(t.Many.toLowerCase())}</option>`;
		for (const row of list) {
			out += `<option value="${row.id}"${String(row.id) === cur ? " selected" : ""}>${e(optionLabel(row))} (${row.total})</option>`;
		}
		if (none > 0 || cur === "none") {
			out += `<option value="none"${cur === "none" ? " selected" : ""}>${e(t.none)} (${none})</option>`;
		}
		return `${out}</select></label>`;
	}

	/** `savedChips()` `:424`: one chip per saved filter, the matching one marked, plus "Edit". */
	savedChips(list: readonly SavedFilter[], current: string): string {
		if (list.length === 0) {
			return "";
		}
		let out = "";
		for (const sf of list) {
			const on = sf.query === current;
			out +=
				`<a class="achip sfchip${on ? " is-on" : ""}" href="/?${e(sf.query)}" data-query="${e(sf.query)}"` +
				`${on ? ' aria-current="true"' : ""}>${icon("star")}<span>${e(sf.name)}</span></a>`;
		}
		return `${out}<a class="achip sfchip-manage" href="/filters" aria-label="Manage saved filters">${icon("edit")}<span>Edit</span></a>`;
	}

	/** `bulkBar()` `:444`: the bar the list prints when `?select=1`. */
	private bulkBar(
		locs: readonly TreeRow[],
		cats: readonly TreeRow[],
		tags: readonly TagCount[],
		back: string,
		allHref: string,
	): string {
		const opts = (rows: readonly TreeRow[], none: string): string =>
			`<option value="">${e(none)}</option>` +
			rows.map((r) => `<option value="${r.id}">${e(optionLabel(r))}</option>`).join("");
		return (
			'\n<form class="bulkbar" id="bulkform" method="post" action="/bulk">\n' +
			`  <input type="hidden" name="csrf" value="${e(this.shell.csrf)}">\n` +
			`  <input type="hidden" name="back" value="${e(back)}">\n` +
			'  <div class="bulkbar-in">\n' +
			'    <span class="selcount" id="selcount" role="status">Select items</span>\n' +
			`    <a class="btn" href="${e(allHref)}" id="sel-all">All on page</a>\n` +
			'    <details class="fsheet bulksheet" id="bulksheet">\n' +
			'      <summary class="btn btn-primary" id="bulk-open">Actions</summary>\n' +
			'      <div class="fpanel" role="dialog" aria-labelledby="bulk-title">\n' +
			'        <div class="fpanel-head"><h2 id="bulk-title">Selected items</h2><button type="button" class="btn btn-ghost" id="bulk-close">Done</button></div>\n' +
			`        <div class="bulkrow"><label class="field"><span>Move to location</span><select name="location_id" id="bulk-loc">${opts(locs, "No location")}</select></label>\n` +
			'          <button class="btn btn-primary" name="action" value="move" id="bulk-move">Move</button></div>\n' +
			`        <div class="bulkrow"><label class="field"><span>Set category</span><select name="category_id" id="bulk-cat">${opts(cats, "No category")}</select></label>\n` +
			'          <button class="btn btn-primary" name="action" value="category" id="bulk-category">Set</button></div>\n' +
			'        <div class="bulkrow"><label class="field"><span>Add tags</span><input type="text" name="tags" id="bulk-tags" placeholder="e.g. Garage, Winter" autocomplete="off" maxlength="400"></label>\n' +
			'          <button class="btn btn-primary" name="action" value="tag_add" id="bulk-tag-add">Add</button></div>\n' +
			(tags.length > 0
				? '        <div class="bulkrow"><label class="field"><span>Remove tag</span><select name="tag_id" id="bulk-tag">' +
					tags.map((t) => `<option value="${t.id}">${e(t.name)}</option>`).join("") +
					"</select></label>\n" +
					'          <button class="btn" name="action" value="tag_remove" id="bulk-tag-remove">Remove</button></div>\n'
				: "") +
			`        <button class="btn btn-wide" name="action" value="labels" id="bulk-labels">${icon("qr")} Print QR labels</button>\n` +
			`        <button class="btn btn-danger btn-wide" name="action" value="delete" id="bulk-delete">${icon("trash")} Delete selected…</button>\n` +
			"      </div>\n" +
			"    </details>\n" +
			"  </div>\n" +
			"</form>\n"
		);
	}

	/**
	 * `savedFiltersPage()` `:613-661`: the saved filters page — open, rename, delete (legacy
	 * `view_saved_filters()`).
	 *
	 * The whitespace is PHP's, artifact for artifact: the `foreach` line prints four spaces once and its
	 * body opens with four more, so the first `<li>` sits eight spaces in and the `endforeach` line's own
	 * four spaces trail every item — which is why the list's `</ul>` is preceded by six. The empty
	 * branch prints the `else` line's two spaces and skips the `endif` line's, and the list branch the
	 * other way round; `test/http/filters.spec.ts` compares every byte of both.
	 */
	savedFiltersPage(
		list: readonly SavedFilter[],
		describe: (query: string) => string,
		error: string | null,
		toast: string | null,
	): string {
		const head = pageStart(this.shell, "Saved filters", "page-locs");
		const tok = e(this.shell.csrf);
		let body =
			'<header class="top top-simple">\n' +
			'  <div class="bar">\n' +
			`    <a class="btn btn-ghost btn-round" href="/" aria-label="Back">${icon("back")}</a>\n` +
			'    <h1 class="title-sm">Saved filters</h1>\n' +
			`    ${menu(this.shell, this.viewer)}  </div>\n` +
			"</header>\n" +
			'<main class="wrap narrow">\n' +
			`  <div class="err" role="alert"${error === null ? " hidden" : ""}>${e(error ?? "")}</div>\n` +
			'  <p class="hint">Set up a search, filters and sort on the list, then tap <b>Save filter</b>. Saved filters appear as chips above the list.</p>\n';
		body += "  ";
		if (list.length === 0) {
			body +=
				`  <div class="empty">${icon("star")}<p>No saved filters yet.</p><a class="btn" href="/">Go to the list</a></div>\n` +
				"  ";
		} else {
			body +=
				'  <ul class="loclist" id="sflist">\n' +
				"    " +
				list
					.map(
						(sf) =>
							`    <li class="loc" id="sf-${sf.id}">\n` +
							'      <div class="loc-main sf-main">\n' +
							`        <a class="loc-name" href="/?${e(sf.query)}">${e(sf.name)}</a>\n` +
							`        <span class="loc-count sf-desc">${e(describe(sf.query))}</span>\n` +
							"      </div>\n" +
							'      <details class="loc-more">\n' +
							`        <summary>${icon("edit")} Edit</summary>\n` +
							'        <div class="loc-actions">\n' +
							`          <form method="post" action="/filters/${sf.id}/rename" class="loc-rename">\n` +
							`            <input type="hidden" name="csrf" value="${tok}">\n` +
							`            <input type="text" name="name" value="${e(sf.name)}" required maxlength="60" autocomplete="off" aria-label="Rename \u201c${e(sf.name)}\u201d">\n` +
							'            <button class="btn">Rename</button>\n' +
							"          </form>\n" +
							'          <div class="loc-btns">\n' +
							`            <form method="post" action="/filters/${sf.id}/delete" data-confirm="Delete the saved filter \u201c${e(sf.name)}\u201d?">\n` +
							`              <input type="hidden" name="csrf" value="${tok}">\n` +
							`              <button class="btn btn-danger">${icon("trash")} Delete</button>\n` +
							"            </form>\n" +
							"          </div>\n" +
							"        </div>\n" +
							"      </details>\n" +
							"    </li>\n" +
							"    ",
					)
					.join("") +
				"  </ul>\n" +
				"  ";
		}
		body += "</main>\n";
		if (toast !== null) {
			body += `<div class="toast" role="status">${e(toast)}</div>`;
		}
		return head + body + pageEnd(this.shell);
	}

	/** `page()` `:491-611`: the list page. */
	async page(args: PageArgs): Promise<string> {
		const defaultSort = this.settings.defaultSort;
		const head = pageStart(this.shell, "", args.select ? "page-select" : "page-list");
		const f = norm(args.f);
		const qs = query(args.q, f, args.sort, defaultSort);
		const listHref = `/${qs.length > 0 ? `?${buildQuery(qs)}` : ""}`;
		const selHref = `/?${buildQuery([...qs, ["select", "1"] as const])}`;
		const filtered = args.q !== "" || active(f);
		const nActive = activeCount(f, args.sort, defaultSort);
		const res = args.res;

		let body = '<header class="top">\n  <div class="bar">\n    <h1 class="brand">';
		body += brandLogo(28, this.shell.logo);
		body += `<span>${e(this.settings.appName)}</span></h1>\n`;
		body += `    <span class="stats">${e(ListView.statsBrief(args.brief.items, args.brief.qty))}</span>\n`;
		body += `    <a class="btn btn-ghost btn-round hide-sm" href="/locations" aria-label="Manage locations &amp; categories" title="Locations &amp; categories">${icon("sliders")}</a>\n`;
		body += `    ${menu(this.shell, this.viewer)}`;
		body += `    <a class="btn btn-primary btn-round" href="${e(ListView.newItemHref(f))}" aria-label="Add item">${icon("plus")}</a>\n`;
		body += "  </div>\n";
		body += '  <form class="filters" action="/" method="get" role="search" id="filters">\n';
		body += '    <label class="search">\n';
		body += `      ${icon("search")}      <input type="search" name="q" value="${e(args.q)}" placeholder="Search items…" aria-label="Search names, places, categories, notes" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="search" id="q">\n`;
		body += "    </label>\n";
		body += '    <div class="frow">\n';
		body += '      <details class="fsheet" id="fsheet">\n';
		body += `        <summary class="btn fbtn" id="filter-open" aria-label="Filter and sort">${icon("filter")}<span>Filter</span><b class="fcount" id="fcount"${nActive > 0 ? "" : " hidden"}>${nActive}</b></summary>\n`;
		body += '        <div class="fpanel" role="dialog" aria-labelledby="fpanel-title">\n';
		body +=
			'          <div class="fpanel-head"><h2 id="fpanel-title">Filter &amp; sort</h2><button type="button" class="btn btn-ghost" id="filter-close">Done</button></div>\n';
		body += `          ${ListView.filterSelect("location", args.locs, f.loc as string, args.brief.unassigned)}`;
		body += `          ${ListView.filterSelect("category", args.cats, f.cat as string, args.brief.uncategorized)}`;
		// The `<?php if` line's own indentation, then the block's first line: PHP prints both, and the
		// capture says the Tag label sits twenty spaces past the category's `</label>`.
		body += "          ";
		if (args.tags.length > 0 || f.tag !== "") {
			body +=
				'          <label class="field"><span>Tag</span>\n' +
				'          <select name="tag" id="tag">\n' +
				'            <option value="">All tags</option>\n' +
				args.tags
					.map(
						(t) =>
							`                        <option value="${t.id}"${String(t.id) === f.tag ? " selected" : ""}>${e(t.name)} (${t.n})</option>\n`,
					)
					.join("") +
				"                      </select></label>\n";
		}
		body += "          ";
		body += "          ";
		DEFS.forEach(([key, def], at) => {
			if (at > 0) {
				// A repeated iteration prints one indentation, not two: measured against the capture.
				body += "          ";
			}
			body +=
				`          <label class="field"><span>${e(def.label)}</span>\n` +
				`          <select name="${key}" id="${key}" data-filter>\n` +
				`            <option value="">${e(def.all)}</option>\n` +
				"            " +
				def.opts
					.map(
						([value, label]) =>
							`<option value="${e(value)}"${f[key] === value ? " selected" : ""}>${e(label)}</option>`,
					)
					.join("") +
				"          </select></label>\n";
		});
		body += "          ";
		body +=
			'          <label class="field"><span>Sort by</span>\n' +
			`          <select name="sort" id="sort" data-default="${e(defaultSort)}">\n` +
			SORTS.map(
				([key, label]) =>
					`                        <option value="${key}"${args.sort === key ? " selected" : ""}>${label}</option>\n`,
			).join("") +
			"                      </select></label>\n";
		body +=
			'          <div class="fpanel-actions">\n' +
			'            <a class="btn" href="/" id="filter-clear">Clear all</a>\n' +
			'            <button class="btn btn-primary" id="filter-apply">Show results</button>\n' +
			"          </div>\n" +
			"        </div>\n" +
			"      </details>\n";
		body += `      <a class="btn fbtn${args.select ? " is-on" : ""}" id="select-toggle" href="${e(args.select ? listHref : selHref)}"${args.select ? ' aria-pressed="true"' : ""}>${icon(args.select ? "x" : "check")}<span>${args.select ? "Done" : "Select"}</span></a>\n`;
		body += "      ";
		if (args.select) {
			body += '      <input type="hidden" name="select" value="1">';
		}
		body += `      <div class="achips" id="achips">${this.activeChips(f, args.sort, args.locs, args.cats, args.tags, args.rawQ)}</div>\n`;
		body += "    </div>\n";
		const curQuery = buildQuery(qs);
		body += "    ";
		body += '    <div class="saved-row" id="saved-row">\n';
		body += "      ";
		if (args.nFav > 0 || f.fav !== "") {
			const favOn = f.fav === "1";
			// `['fav' => $v] + $f` (`ListView.php:558`): PHP's array union puts `fav` FIRST, so the
			// chip's href is `?fav=1&loc=…&sort=…` and not the filter order minus one key.
			const favQuery = buildQuery(
				query(args.q, { ...f, fav: favOn ? "" : "1" }, args.sort, defaultSort, [
					"fav",
					...FILTER_KEYS.filter((key) => key !== "fav"),
				]),
			);
			body += `      <a class="achip chip-fav${favOn ? " is-on" : ""}" id="fav-chip" href="${e(`/${favQuery !== "" ? `?${favQuery}` : ""}`)}"${favOn ? ' aria-pressed="true"' : ""}>${icon("star")} Favourites <b>${args.nFav}</b></a>\n`;
			body += "      ";
		}
		body += `      <div class="saved-chips" id="saved-chips">${this.savedChips(args.saved, curQuery)}</div>\n`;
		body += `      <details class="savefilter" id="savefilter"${curQuery === "" ? " hidden" : ""}>\n`;
		body += `        <summary class="btn btn-sm" id="savefilter-open">${icon("star")} Save filter</summary>\n`;
		body += '        <div class="savefilter-form">\n';
		body +=
			'          <input type="text" name="name" id="sf-name" form="sf-form" maxlength="60" required autocomplete="off" enterkeyhint="done" placeholder="Name, e.g. Garage tools" aria-label="Name of the saved filter">\n';
		body += '          <button class="btn btn-primary" form="sf-form" id="sf-save">Save</button>\n';
		body += "        </div>\n";
		body += "      </details>\n";
		body += "    </div>\n";
		body += "  </form>\n";
		body += '  <form method="post" action="/filters" id="sf-form" class="vh-form">\n';
		body += `    <input type="hidden" name="csrf" value="${e(this.shell.csrf)}">\n`;
		// The `foreach` line prints its indentation and the inputs follow it inline; the closing tag's
		// line continues on the same output line, so it keeps all six of its spaces.
		body += `    ${qs.map(([key, value]) => `<input type="hidden" name="${e(key)}" value="${e(value)}" data-sf>`).join("")}  </form>\n`;
		body += "</header>\n";
		body += '<main class="wrap">\n';
		body += `  ${!args.select && !filtered ? this.recent(args.recent) : ""}  ${await this.statsSection(args.brief, args.stats, args.statsOpen)}`;
		body += `  <p class="count" id="count">${e(ListView.countText(res.total, filtered) + ListView.fixedNote(res.fixed))}</p>\n`;
		body += `  <div class="grid${this.settings.listView === "compact" ? " is-compact" : ""}" id="grid" aria-live="polite">${this.cards(res.items, args.select, args.all)}</div>\n`;
		body += `  <div class="empty" id="empty"${res.total > 0 ? " hidden" : ""}>\n`;
		body += `    ${icon("box")}    <p class="empty-title" id="empty-title">${filtered ? "Nothing matches." : "Your catalog is empty."}</p>\n`;
		body += `    <p class="empty-sub" id="empty-sub">${filtered ? "Try another word or clear the filters." : "Snap a photo of something, give it a name and a place. That’s it."}</p>\n`;
		body += `    <a class="btn btn-primary" id="empty-add" href="/new"${filtered ? " hidden" : ""}>${icon("camera")} Add your first item</a>\n`;
		body += `    <a class="btn" id="empty-clear" href="/"${filtered ? "" : " hidden"}>Clear search &amp; filters</a>\n`;
		body += "  </div>\n";
		body += `  <button class="btn btn-wide" id="more" data-page="1"${res.more ? "" : " hidden"}>Show more</button>\n`;
		body += '  <footer class="foot">\n';
		body += '    <a href="/locations">Locations</a>\n';
		body += '    <a href="/categories">Categories</a>\n';
		body += '    <a href="/export.csv" download>Export CSV</a>\n';
		if (this.shell.signInEnabled) {
			body += `        <form method="post" action="/logout"><input type="hidden" name="csrf" value="${e(this.shell.csrf)}"><button class="linkbtn">Sign out</button></form>\n`;
		}
		body += `        <span class="app-version" title="Apotheke version">v${e(this.version)}</span>\n`;
		body += "  </footer>\n";
		body += "</main>\n";
		if (args.select) {
			body += this.bulkBar(args.locs, args.cats, args.tags, selHref, `${selHref}&all=1`);
		} else {
			body += `<a class="fab" href="${e(ListView.newItemHref(f))}" id="fab" aria-label="Add item">${icon("camera")}</a>\n`;
		}
		if (args.toast !== null) {
			body += `<div class="toast" role="status">${e(args.toast)}</div>`;
		}
		return head + body + pageEnd(this.shell);
	}
}

/** `money()`'s number: `number_format($v, 2, $d, $t)`. */
const numberFormat2 = (value: number, decimal: string, thousands: string): string => {
	const fixed = value.toFixed(2);
	const [whole, fraction] = fixed.split(".") as [string, string];
	return whole.replace(/\B(?=(\d{3})+(?!\d))/g, thousands) + decimal + fraction;
};
