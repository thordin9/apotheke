import { UserError } from "../auth/users";
import { publicBase } from "../branding";
import { type Sql, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { pageEnd, pageStart } from "../html/page";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { all } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";
import { settingsFor, shellFor } from "./item-page";
import { labelQr } from "./label-qr";
import { ListView } from "./list-view";

interface Label {
	title: string;
	sub: string;
	path: string;
}
interface Sheet {
	heading: string;
	labels: Label[];
	back: string;
	options?: [string, string][];
}
const locationLabel = (r: TreeRow): Label => ({
	title: r.name,
	sub: ListView.itemNoun(r.total),
	path: "/?loc=" + r.id,
});

async function itemLabels(sql: Sql, ids: number[], byLocation = false) {
	const query = byLocation
		? "WHERE i.location_id IN (SELECT value FROM json_each(?)) ORDER BY i.sort_key ASC,i.id DESC LIMIT 1000"
		: "JOIN json_each(?) j ON i.id=j.value ORDER BY j.key";
	const rows = await sql.all(
		statement(
			"SELECT i.id,i.name,l.name AS location FROM items i LEFT JOIN locations l ON l.id=i.location_id " +
				query,
			[JSON.stringify(ids)],
		),
	);
	return rows.map((r) => ({ title: String(r.name), sub: String(r.location ?? ""), path: "/item/" + r.id }));
}

export async function sheet(sql: Sql, path: string, q: URLSearchParams): Promise<Sheet> {
	const single = /^\/item\/(\d+)\/label$/.exec(path);
	if (single) {
		const labels = await itemLabels(sql, [Number(single[1])]);
		if (!labels[0]) throw new UserError("Item not found.", 404);
		return { labels, heading: labels[0].title, back: labels[0].path };
	}
	const ids = [
		...new Set(
			(q.get("ids") ?? "")
				.split(",")
				.map(Number)
				.filter((x) => Number.isSafeInteger(x) && x > 0),
		),
	];
	if (ids.length > 500) throw new UserError("Print at most 500 labels at once.", 422);
	if (ids.length) {
		const labels = await itemLabels(sql, ids);
		return { labels, heading: ListView.itemNoun(labels.length) + " selected", back: "/?select=1" };
	}
	const locations = await all(sql, "location");
	const loc = q.get("loc") ?? "";
	const back = "/locations";
	if (!/^\d+$/.test(loc)) return { back, heading: "All locations", labels: locations.map(locationLabel) };
	const start = locations.findIndex((l) => l.id === Number(loc));
	const parent = locations[start];
	if (!parent) throw new UserError("Location not found.", 404);
	let end = start + 1;
	while (end < locations.length && (locations[end]?.depth ?? 0) > parent.depth) end++;
	const tree = locations.slice(start, end);
	const base = "/labels?loc=" + parent.id;
	const options: [string, string][] = [[base, "Location label"]];
	if (tree.length > 1) options.push([base + "&sub=1", "Location + sub-locations"]);
	options.push([base + "&items=1", "One label per item"], ["/labels", "All locations"]);
	const labels =
		q.get("items") === "1"
			? await itemLabels(
					sql,
					tree.map((l) => l.id),
					true,
				)
			: (q.get("sub") === "1" ? tree : [parent]).map(locationLabel);
	return { back, heading: parent.name, labels, options };
}

export async function labelPage(ctx: Ctx) {
	let result: Sheet;
	try {
		result = await sheet(ctx.session.sql, ctx.path, ctx.url.searchParams);
	} catch (error) {
		if (!(error instanceof UserError)) throw error;
		return html(errorPage(shellFor(ctx), error.message), error.status);
	}
	const { labels, heading, back, options } = result;
	const values = await (await settingsFor(ctx)).values();
	const base = publicBase(ctx, new Map(Object.entries(values)));
	const shell = shellFor(ctx);
	const version = ["width_mm", "height_mm", "columns", "gap_mm", "border", "show_sub", "show_url"]
		.map((k) => Number(values["label_" + k]))
		.join("-");
	const figures = labels
		.map(({ title, sub, path }) => {
			const url = base + path;
			return `<figure class="label" data-url="${e(url)}">
 ${labelQr(url, title)}
 <figcaption><b>${e(title)}</b>${sub && values.label_show_sub ? `<span>${e(sub)}</span>` : ""}${values.label_show_url ? `<small>${e(url.replace(/^https?:\/\//, ""))}</small>` : ""}</figcaption>
 </figure>`;
		})
		.join("\n");
	return html(
		pageStart(shell, "Labels", "page-labels") +
			`
<link rel="stylesheet" href="/labels.css?v=${version}" id="labels-css">
<header class="top top-simple no-print"><div class="bar">
<a class="btn btn-ghost btn-round" href="${e(back)}" data-back aria-label="Back">${icon("back")}</a>
<h1 class="title-sm">QR labels</h1>
<button type="button" class="btn btn-primary" id="print" data-print>${icon("printer")}<span class="hide-xs">Print</span></button>
</div></header>
<main class="wrap labels-wrap"><div class="no-print labels-intro">
<h2 class="item-name">${e(heading)}</h2>
<p class="hint">Scan a label with the phone camera to open ${options ? "the matching list or item" : "it"} in Apotheke. Links point to <b>${e(base)}</b>${values.public_url ? "" : ' (change it in <a href="/settings/general">Settings → General</a>)'}.</p>
<p class="hint labels-size">${labels.length} label${labels.length === 1 ? "" : "s"} · ${values.label_width_mm} × ${values.label_height_mm} mm, ${values.label_columns} per row (<a href="/settings/labels">change</a>)</p>
${options ? `<nav class="label-opts" aria-label="Label sets">${options.map(([href, name]) => `<a class="achip" href="${e(href)}">${name}</a>`).join("")}</nav>` : ""}
</div>
${figures ? `<div class="labels" id="labels">${figures}</div>` : `<div class="empty">${icon("qr")}<p class="empty-title">Nothing to print yet.</p></div>`}
</main>` +
			pageEnd(shell),
	);
}
