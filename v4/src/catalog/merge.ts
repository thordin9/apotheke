import { ActivityLogger } from "../activity/logger";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { validPhotoName } from "../backup/dump";
import { GuardFailed, runUnit } from "../db/guard";
import { type Row, type Sql, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { cleanLine, fold } from "../platform/text";
import { set as setTags } from "../taxonomy/tags";
import { type Selected, selection, unchanged } from "./bulk";
import { Calendar } from "./calendar";
import { from } from "./filters";
import { moneyInput } from "./item-input";
import { ItemList } from "./item-list";
import { settingsFor, shellFor } from "./item-page";
import { refused, wantsJson } from "./item-save-page";
import { SearchIndex } from "./search-index";

const fields = {
	location_id: "Location",
	category_id: "Category",
	min_qty: "Running low at",
	value_cents: "Purchase price",
	purchase_date: "Purchase date",
	expires_on: "Expiry / warranty",
	serial: "Serial number",
	barcode: "Barcode",
};
export function preview(source: Selected, target: Selected) {
	const src = source.row,
		dst = target.row;
	if (src.id === dst.id) throw new UserError("Pick a different item to merge into.", 422);
	const result: Row = { ...dst };
	const fills: Record<string, string> = {};
	const empty = (v: unknown) => v == null || v === "";
	for (const [key, label] of Object.entries(fields)) {
		if (empty(dst[key]) && !empty(src[key])) {
			result[key] = src[key];
			fills[key] = label;
		}
	}
	const notes = String(src.notes).trim();
	if (notes && !String(dst.notes).includes(notes)) {
		result.notes = [...(String(dst.notes).trim() + "\n\n" + notes).trim()].slice(0, 5000).join("");
		fills.notes = "Notes (appended)";
	}
	const lending = src.lent_to == null ? "" : dst.lent_to == null ? "copied" : "kept";
	const tags = [...new Set([...target.tags, ...source.tags])];
	const quantity = Math.min(1000000, Number(src.quantity) + Number(dst.quantity));
	return { source, target, result, fills, lending, tags, quantity };
}
type Plan = ReturnType<typeof preview>;
export async function combine(sql: Sql, plan: Plan, history: ActivityLogger) {
	const { source, target, result: r, fills, lending, tags, quantity } = plan;
	const src = source.row,
		dst = target.row,
		sid = Number(src.id),
		tid = Number(dst.id);
	const loan = lending === "copied" ? src : dst;
	const cover = target.photos[0]?.file ?? source.photos[0]?.file ?? null;
	const search = fold([dst.name, r.notes, r.serial, r.barcode, ...tags].join("\n"));
	// Both input rows and their media must still match the preview.
	const steps = [
		unchanged(source),
		unchanged(target),
		statement("UPDATE item_photos SET item_id=?,position=position+? WHERE item_id=?", [
			tid,
			target.photos.length,
			sid,
		]),
		statement("UPDATE item_attachments SET item_id=? WHERE item_id=?", [tid, sid]),
		statement("UPDATE activity SET item_id=? WHERE item_id=?", [tid, sid]),
		statement("DELETE FROM recent_views WHERE item_id=?", [sid]),
		statement(
			"UPDATE items SET location_id=?,category_id=?,quantity=?,min_qty=?,notes=?,value_cents=?,purchase_date=?,expires_on=?,serial=?,barcode=?,image=?,lent_to=?,lent_at=?,lent_due=?,favourite=?,search=?,updated_at=? WHERE id=?",
			[
				r.location_id,
				r.category_id,
				quantity,
				r.min_qty,
				r.notes,
				r.value_cents,
				r.purchase_date,
				r.expires_on,
				r.serial,
				r.barcode || null,
				cover,
				loan.lent_to,
				loan.lent_at,
				loan.lent_due,
				Number(Boolean(src.favourite || dst.favourite)),
				search,
				history.now,
				tid,
			],
		),
		statement("DELETE FROM items WHERE id=?", [sid]),
	];
	await setTags(sql, tid, tags, history.now, steps);
	history.queue(steps, {
		itemId: tid,
		itemName: String(dst.name),
		action: "merged",
		details: {
			from: src.name,
			from_id: sid,
			quantity: [dst.quantity, quantity],
			...(source.photos.length ? { photos: source.photos.length } : {}),
			...(source.attachments.length ? { attachments: source.attachments.length } : {}),
			...(Object.keys(fills).length ? { filled: Object.values(fills) } : {}),
			...(lending ? { lending } : {}),
		},
	});
	await runUnit(sql, steps);
}

function header(back: string) {
	return `<header class="top top-simple"><div class="bar"><a class="btn btn-ghost btn-round" href="${back}" aria-label="Back">${icon("back")}</a><h1 class="title-sm">Merge duplicates</h1><span class="spacer"></span></div></header>`;
}
async function pick(ctx: Ctx, source: Selected) {
	const sql = ctx.session.sql,
		src = source.row;
	const values = await (await settingsFor(ctx)).values();
	const q = cleanLine(ctx.url.searchParams.get("q") ?? "", 200);
	const key = fold(String(src.name));
	const query = q || key.trim().split(/\s+/).slice(0, 2).join(" ");
	const calendar = new Calendar(
		clockFrom(ctx.config.appClock).now(),
		String(values.timezone ?? "UTC"),
		Number(values.expiry_soon_days ?? 30),
	);
	const list = new ItemList(sql, new SearchIndex(sql, values.search_typos !== false), calendar, 31);
	const hits = query
		? (await list.search(query, from(new URLSearchParams()), "name", "name", 1, 31)).items
		: [];
	const barcode =
		!q && src.barcode
			? await sql.all(
					statement(
						"SELECT i.id,i.name,i.quantity,i.image,l.name AS location FROM items i LEFT JOIN locations l ON l.id=i.location_id WHERE i.barcode=? AND i.id<>? LIMIT 30",
						[src.barcode, src.id],
					),
				)
			: [];
	const unique = new Map([...barcode, ...hits].filter((r) => r.id !== src.id).map((r) => [r.id, r]));
	const exact = (name: unknown) => Number(fold(String(name)) === key);
	const rows = [...unique.values()].sort((a, b) => exact(b.name) - exact(a.name)).slice(0, 30);
	const url = "/item/" + src.id;
	const links = rows
		.map(
			(c) =>
				`<li><a class="merge-pick" href="${url}/merge?into=${c.id}" data-id="${c.id}">${validPhotoName(c.image) ? `<img src="/media/thumb/${e(c.image)}" alt="" loading="lazy">` : `<span class="ph">${icon("box")}</span>`}<span class="merge-name"><b>${e(String(c.name))}</b><small>${e(String(c.location || "No location"))} · qty ${c.quantity}</small></span>${icon("back")}</a></li>`,
		)
		.join("");
	return (
		header(url) +
		`<main class="wrap narrow"><h2 class="item-name">Merge “${e(String(src.name))}” into…</h2>
 <p class="lead">Pick the item to keep. Its quantity grows by ${src.quantity}. Photos, attachments, tags, history and empty fields come over from “${e(String(src.name))}”, which is then removed. You confirm on the next screen.</p>
 <form class="search merge-search" method="get" action="${url}/merge" role="search">${icon("search")}<input type="search" name="q" value="${e(q)}" placeholder="Search for the item to keep" autocomplete="off" enterkeyhint="search" id="merge-q" aria-label="Search for the item to keep"></form>
 ${links ? `<ul class="merge-list" id="merge-list">${links}</ul>` : `<div class="empty">${icon("search")}<p class="empty-title">${q ? `Nothing matches “${e(q)}”.` : "No similar items found."}</p></div>`}</main>`
	);
}

function confirmation(plan: Plan, currency: string, count: number, csrf: string) {
	const { source, target, result, fills, quantity, tags, lending } = plan;
	const src = source.row,
		dst = target.row,
		url = "/item/" + src.id;
	const changes: string[] = [];
	const add = (key: string, value: string) =>
		changes.push(`<li><span class="act-field">${e(key)}</span> ${value}</li>`);
	add("Quantity", `<b>${dst.quantity}</b> + <b>${src.quantity}</b> = <b>${quantity}</b>`);
	if (source.photos.length) add("Photos", `+${source.photos.length} (after the current ones)`);
	if (source.attachments.length) add("Attachments", "+" + source.attachments.length);
	const fresh = tags.filter((t) => !target.tags.includes(t));
	if (fresh.length) add("Tags", "+ " + e(fresh.join(", ")));
	for (const [field, label] of Object.entries(fills)) {
		if (field === "notes") {
			add("Notes", "the source’s notes are appended");
			continue;
		}
		const v =
			field === "location_id"
				? source.location
				: field === "category_id"
					? source.category
					: field === "value_cents"
						? moneyInput(Number(result[field])) + " " + currency
						: String(result[field]);
		add(label, `empty → “${e(v)}”`);
	}
	if (lending === "copied") add("Lending", `lent to <b>${e(String(src.lent_to))}</b> is taken over`);
	if (lending === "kept")
		add(
			"Lending",
			`both are lent: the loan to <b>${e(String(dst.lent_to))}</b> is kept, the other one is dropped`,
		);
	if (src.favourite && !dst.favourite) add("Favourite", "★ is kept");
	if (count) add("History", `${count} entr${count === 1 ? "y moves" : "ies move"} over`);
	const card = (item: Selected, cl: string, label: string) =>
		`<div class="merge-card merge-${cl}"><small>${label}</small><b>${e(String(item.row.name))}</b><span>${e(item.location || "No location")}</span></div>`;
	return (
		header(url + "/merge") +
		`<main class="wrap narrow"><h2 class="item-name">Merge into “${e(String(dst.name))}”?</h2>
 <div class="merge-pair" id="merge-pair">${card(source, "src", "Removed")}<span class="merge-arrow" aria-hidden="true">${icon("merge")}</span>${card(target, "dst", "Kept")}</div>
 <ul class="act-changes merge-changes" id="merge-changes">${changes.join("")}</ul>
 <p class="hint">Fields the kept item already has stay as they are. Everything happens in one step. If anything fails, nothing changes.</p>
 <form method="post" action="${url}/merge" class="itemform" id="mergeform">
 <input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="into" value="${dst.id}"><input type="hidden" name="confirm" value="1">
 <div class="actionbar actionbar-form"><div class="actionbar-in"><a class="btn" href="${url}">Cancel</a><button class="btn btn-primary" id="merge-confirm">${icon("merge")} Merge</button></div></div></form></main>`
	);
}

export async function mergePage(ctx: Ctx) {
	const sql = ctx.session.sql,
		id = Number(ctx.path.split("/")[2]);
	const post = ctx.method === "POST";
	const raw = (post ? ctx.post : ctx.url.searchParams).get("into") ?? "";
	const into = /^\d+$/.test(raw) ? Number(raw) : null;
	const [source, target] = await selection(sql, into === null ? [id] : [id, into]);
	if (!source || source.row.id !== id) return refused(ctx, 404, "Item not found.");
	await ctx.session.ensureToken();
	const shell = shellFor(ctx);
	if (post && ctx.post.get("confirm") !== "1") return redirectTo(ctx, `/item/${id}/merge?into=${into ?? 0}`);
	if (!post && into === null)
		return html(pageStart(shell, "Merge duplicates") + (await pick(ctx, source)) + pageEnd(shell));
	if (!target) return refused(ctx, 404, "Item not found.");
	try {
		const plan = preview(source, target);
		if (post) {
			await combine(
				sql,
				plan,
				new ActivityLogger(() => ctx.actor?.username || null, clockFrom(ctx.config.appClock).stamp()),
			);
			return wantsJson(ctx)
				? Response.json({ ok: true, id: into, quantity: plan.quantity })
				: redirectTo(ctx, `/item/${into}?merged=${encodeURIComponent(String(source.row.name))}`);
		}
		const [row] = await sql.all(statement("SELECT COUNT(*) AS n FROM activity WHERE item_id=?", [id]));
		const values = await (await settingsFor(ctx)).values();
		return html(
			pageStart(shell, "Merge") +
				confirmation(plan, String(values.currency ?? ""), Number(row?.n), shell.csrf) +
				pageEnd(shell),
		);
	} catch (error) {
		if (error instanceof UserError) return refused(ctx, error.status, error.message);
		if (error instanceof GuardFailed)
			return refused(ctx, 409, "This item was changed by someone else. Try again.");
		throw error;
	}
}
