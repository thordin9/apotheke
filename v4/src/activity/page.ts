import { int, missing, settingsFor, shellFor, str } from "../catalog/item-page";
import { statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { ACTIVITY_PAGE, clampPage, listActivity } from "./log";
import { ActivityView } from "./view";

export async function activityPage(ctx: Ctx): Promise<Response> {
	const sql = ctx.session.sql;
	const page = clampPage(int(ctx.url.searchParams, "page"));
	const raw = str(ctx.url.searchParams, "item");
	const id = /^\d+$/.test(raw) ? Number(raw) : null;
	let name: string | null = null;
	if (id !== null) {
		if (!Number.isSafeInteger(id)) return missing(ctx);
		const [row] = await sql.all(
			statement(
				"SELECT COALESCE((SELECT name FROM items WHERE id=?),(SELECT item_name FROM activity WHERE item_id=? ORDER BY id DESC LIMIT 1)) AS name",
				[id, id],
			),
		);
		if (row?.name == null) return missing(ctx);
		name = String(row.name);
	}
	const rows = await listActivity(sql, id, page);
	const settings = await (await settingsFor(ctx)).values();
	const view = new ActivityView(
		String(settings.currency),
		String(settings.time_format),
		String(settings.timezone),
	);
	const href = (n: number) => {
		const params = new URLSearchParams();
		if (id !== null) params.set("item", String(id));
		if (n > 1) params.set("page", String(n));
		return "/activity" + (params.size ? "?" + e(params.toString()) : "");
	};
	const shell = shellFor(ctx);
	const body =
		rows.length === 0
			? `<div class="empty">${icon("clock")}<p class="empty-title">No activity yet.</p><p class="empty-sub">Changes to your items show up here.</p></div>`
			: `${view.items(rows.slice(0, ACTIVITY_PAGE), id === null)}
 <nav class="pager" aria-label="Pages">
 ${page > 1 ? `<a class="btn" href="${href(page - 1)}" rel="prev">Newer</a>` : ""}
 ${rows.length > ACTIVITY_PAGE ? `<a class="btn" href="${href(page + 1)}" rel="next" id="act-older">Older</a>` : ""}
 </nav>`;
	return html(
		pageStart(shell, name === null ? "Recent activity" : "History: " + name, "page-activity") +
			`<header class="top top-simple">
 <div class="bar">
 <a class="btn btn-ghost btn-round" href="${id === null ? "/" : "/item/" + id}" data-back aria-label="Back">${icon("back")}</a>
 <h1 class="title-sm">${id === null ? "Recent activity" : "History"}</h1>
 <span class="spacer"></span>
 </div>
 </header>
 <main class="wrap narrow" id="activity">
 ${name === null ? "" : `<h2 class="item-name">${e(name)}</h2>`}
 ${body}
 </main>` +
			pageEnd(shell),
		200,
		{ "Cache-Control": "no-store" },
	);
}
