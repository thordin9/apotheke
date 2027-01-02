import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { viewerOf } from "../control-panel/sections";
import { type Row, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { menu } from "../html/menu";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { fold } from "../platform/text";
import { all } from "../taxonomy/repo";
import { optionLabel } from "../taxonomy/tree";
import { settingsFor, shellFor } from "./item-page";
import { refused, wantsJson } from "./item-save-page";
import { ItemView } from "./item-view";
import { check, finish, resolve, start } from "./stocktake";

function summary(r: Row) {
	return [
		`${Number(r.found)} of ${Number(r.expected)} found`,
		...["missing", "misplaced", "moved"].filter((k) => Number(r[k]) > 0).map((k) => `${Number(r[k])} ${k}`),
	].join(" · ");
}
const toast = (text: string) => `<div class="toast" role="status">${e(text)}</div>`;
function ticks(lines: Row[], s: Row, token: string) {
	const expected = lines.filter((l) => l.expected),
		other = lines.filter((l) => !l.expected);
	const n = expected.filter((l) => l.found).length;
	const pct = expected.length ? Math.round((n * 100) / expected.length) : 100;
	const list = (rows: Row[]) =>
		rows
			.filter((l) => l.item_id != null)
			.map((l) => {
				const on = !!l.found,
					name = e(String(l.item_name)),
					id = Number(l.item_id);
				const img = /^[a-f0-9]{32}\.jpg$/.test(String(l.image))
					? `<img src="/media/thumb/${l.image}" alt="" loading="lazy">`
					: icon("box");
				return `<li><form method="post" action="/stocktake/${s.id}/check" class="stk-line${l.expected ? "" : " is-misplaced"}">${token}<input type="hidden" name="item_id" value="${id}"><input type="hidden" name="found" value="${on ? 0 : 1}"><button class="stk-tick" aria-pressed="${on}" data-id="${id}" aria-label="${on ? (l.expected ? "Untick" : "Remove") : "Found"} ${name}"><span class="stk-img">${img}</span><span class="stk-text"><b>${name}</b><span>${l.expected ? "" : "Belongs in "}${e(String(l.home_location || "no location"))}</span></span><span class="stk-box">${icon(l.expected ? "check" : "x")}</span></button></form></li>`;
			})
			.join("");
	let out = `<div class="stk-progress" id="stk-progress"><p><b id="stk-count">${n} of ${expected.length}</b> found${other.length ? ` · <b class="stk-mis-n">${other.length} misplaced</b>` : ""}</p><div class="stk-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Progress"><span class="stk-fill stk-w${Math.round(pct / 5) * 5}"></span></div></div>`;
	if (other.length)
		out += `<h2 class="set-h">Found here, belongs elsewhere</h2><ul class="stk-list" id="stk-misplaced">${list(other)}</ul>`;
	out += '<h2 class="set-h">Expected here</h2>';
	if (expected.length) return out + `<ul class="stk-list" id="stk-expected">${list(expected)}</ul>`;
	return (
		out +
		`<p class="hint" id="stk-none">No items are recorded in this location yet. Scan anything you find – it will be listed as misplaced – or add what is here as new items.</p>` +
		(s.location_id
			? `<p><a class="btn btn-sm stk-addhere" id="stk-addhere" href="/new?loc=${s.location_id}">${icon("plus")} Add an item here</a></p>`
			: "")
	);
}

async function stocktake(ctx: Ctx) {
	const sql = ctx.session.sql,
		post = ctx.method === "POST",
		viewer = viewerOf(ctx),
		q = ctx.url.searchParams,
		now = clockFrom(ctx.config.appClock).stamp();
	await ctx.session.ensureToken();
	const shell = shellFor(ctx),
		token = `<input type="hidden" name="csrf" value="${e(shell.csrf)}">`;
	const header = (title: string, back: string) =>
		pageStart(shell, title, "page-stocktake") +
		`<header class="top top-simple"><div class="bar"><a class="btn btn-ghost btn-round" href="${back}" aria-label="Back">${icon("back")}</a><h1 class="title-sm">${title}</h1><span class="spacer"></span>${menu(shell, viewer)}</div></header>`;
	const [, , raw, action] = ctx.path.split("/");
	if (!raw) {
		if (post) {
			const loc = ctx.post.get("location_id") ?? "";
			if (!/^\d+$/.test(loc)) throw new UserError("Choose a location to check.", 422);
			return redirectTo(ctx, "/stocktake/" + (await start(sql, Number(loc), now)));
		}
		const locations = await all(sql, "location");
		const history = await sql.all(
			statement(
				`SELECT s.*,count(l.id) - count(CASE WHEN l.expected=0 THEN 1 END) expected,count(CASE WHEN l.expected AND l.found THEN 1 END) found,count(CASE WHEN l.expected=0 THEN 1 END) misplaced,count(CASE WHEN l.expected AND NOT l.found THEN 1 END) missing,s.moves_applied moved FROM stocktakes s LEFT JOIN stocktake_lines l ON s.id=l.stocktake_id GROUP BY s.id ORDER BY s.status='open' DESC,s.id DESC LIMIT 100`,
			),
		);
		let out = header("Stocktake", "/") + '<main class="wrap narrow" id="stocktakes">';
		out += locations.length
			? `<form method="post" action="/stocktake" class="setform stk-start" id="stk-start">${token}<p class="lead">Check one location – and everything inside it – against the catalog: tick or scan what you find.</p><label class="field"><span>Location</span><select name="location_id" id="stk-loc" required>${locations.map((l) => `<option value="${l.id}"${l.id === Number(q.get("loc")) ? " selected" : ""}>${e(optionLabel(l))} (${l.total})</option>`).join("")}</select></label><button class="btn btn-primary btn-wide" id="stk-go">${icon("check")} Start stocktake</button></form>`
			: `<div class="empty">${icon("pin")}<p class="empty-title">No locations yet.</p><p class="empty-sub">Add a location first, then check what is in it.</p></div>`;
		if (history.length)
			out += `<h2 class="set-h">History</h2><ul class="stk-hist" id="stk-history">${history.map((h) => `<li class="stk-h stk-${e(String(h.status))}"><a href="/stocktake/${h.id}"><b>${e(String(h.location_name))}</b><span>${h.status === "cancelled" ? "Cancelled" : h.status === "open" ? "In progress · " + summary({ ...h, missing: 0 }) : summary(h)}</span><time>${e(String(h.finished_at ?? h.started_at))}</time></a></li>`).join("")}</ul>`;
		return html(
			out + "</main>" + (q.get("done") === "cancelled" ? toast("Stocktake cancelled") : "") + pageEnd(shell),
		);
	}
	const id = Number(raw),
		url = "/stocktake/" + id;
	const [s] = await sql.all(statement("SELECT * FROM stocktakes WHERE id=?", [id]));
	if (!s) throw new UserError("Stocktake not found.", 404);
	const open = s.status === "open",
		location = `<h2 class="item-name stk-loc">${icon("pin")} ${e(String(s.location_name))}</h2>`;
	const lines = async () =>
		(
			await sql.all(
				statement(
					"SELECT l.*,i.image FROM stocktake_lines l LEFT JOIN items i ON i.id=l.item_id WHERE stocktake_id=? ORDER BY l.id",
					[id],
				),
			)
		).sort((a, b) => {
			const x = fold(String(a.item_name)),
				y = fold(String(b.item_name));
			return x < y ? -1 : x > y ? 1 : 0;
		});
	let error: UserError | undefined;
	if (post && (action === "finish" || action === "cancel")) {
		const moves = action === "finish" && ctx.post.get("moves") === "1";
		if (moves && !viewer?.allows("move")) throw new UserError("You cannot move items.", 403);
		const count = await finish(sql, s, action, moves, now, ctx.actor?.username || null);
		return redirectTo(
			ctx,
			action === "cancel" ? "/stocktake?done=cancelled" : url + "/report?finished=" + count,
		);
	}
	if (post && action === "check") {
		try {
			const item = ctx.post.get("item_id") ?? "";
			const result = await check(
				sql,
				id,
				/^\d+$/.test(item) ? Number(item) : await resolve(sql, ctx.post.get("code") ?? ""),
				ctx.post.get("found") !== "0",
				now,
			);
			if (wantsJson(ctx))
				return Response.json(
					{ ok: true, ...result, html: ticks(await lines(), s, token) },
					{ headers: { "Cache-Control": "no-store" } },
				);
			return redirectTo(ctx, url);
		} catch (err) {
			if (!(err instanceof UserError) || wantsJson(ctx)) throw err;
			error = err;
		}
	} else if (post || (action && action !== "report")) throw new UserError("Page not found.", 404);
	const rows = await lines();
	if (error || (!action && open))
		return html(
			header("Stocktake", "/stocktake") +
				`<main class="wrap narrow" id="stocktake" data-id="${id}">${location}
 <form method="post" action="${url}/check" class="stk-scan" id="stk-scan" autocomplete="off">${token}<input type="hidden" name="found" value="1">
 <label class="field-l" for="stk-code">Scan a QR label or barcode</label><div class="scanrow">
 <input type="text" name="code" id="stk-code" maxlength="300" autocapitalize="off" spellcheck="false" enterkeyhint="go" placeholder="Barcode, QR link or #id"${error ? ' aria-invalid="true" aria-describedby="stk-err"' : ""}>
 <button type="button" class="btn" data-scan="#stk-code" data-scan-submit hidden>${icon("qr")} Scan</button>
 <button class="btn btn-primary" id="stk-add" aria-label="Mark as found">${icon("check")}</button></div>
 ${error ? `<div class="err" role="alert" id="stk-err">${e(error.message)}</div>` : ""}</form>
 <div id="stk-body" aria-live="polite">${ticks(rows, s, token)}</div></main>
 <div class="actionbar"><div class="actionbar-in"><form method="post" action="${url}/cancel" data-confirm="Cancel this stocktake? Nothing is changed.">${token}<button class="btn" id="stk-cancel">${icon("x")} Cancel</button></form>
 <a class="btn btn-primary" href="${url}/report" id="stk-finish">${icon("check")} Finish</a></div></div>` +
				ItemView.scanDialog() +
				pageEnd(shell),
			error?.status ?? 200,
		);
	const groups = {
		found: rows.filter((l) => l.expected && l.found),
		missing: rows.filter((l) => l.expected && !l.found),
		misplaced: rows.filter((l) => !l.expected),
	};
	const counts = Object.entries(groups);
	const sum = summary({
		expected: groups.found.length + groups.missing.length,
		found: groups.found.length,
		missing: groups.missing.length,
		misplaced: groups.misplaced.length,
		moved: s.moves_applied,
	});
	let out =
		header(open ? "Finish stocktake" : "Stocktake report", open ? url : "/stocktake") +
		`<main class="wrap narrow" id="stk-report">${location}<p class="lead" id="stk-summary">${sum}${open ? "" : ` · ${s.status === "cancelled" ? "cancelled" : "finished"} ${e(String(s.finished_at))}`}</p><div class="stk-tiles">${counts.map(([k, a]) => `<div class="stk-tile t-${k}"><b>${a.length}</b><span>${k}</span></div>`).join("")}</div>`;
	for (const key of ["missing", "misplaced", "found"] as const) {
		const a = groups[key];
		out += `<section class="stk-rep" id="rep-${key}"><h2 class="set-h">${key.charAt(0).toUpperCase() + key.slice(1)} <span class="muted-n">${a.length}</span></h2><ul class="stk-replist">${a.map((l) => `<li>${l.item_id ? `<a href="/item/${l.item_id}">${e(String(l.item_name))}</a>` : e(String(l.item_name))}<span>${l.expected ? "" : "belongs in "}${e(String(l.home_location || "no location"))}${l.moved ? " · <b>moved here</b>" : ""}</span></li>`).join("")}</ul></section>`;
	}
	if (open) {
		const apply = (await (await settingsFor(ctx)).values()).stocktake_apply_moves;
		out += `<form method="post" action="${url}/finish" class="setform" id="stk-finish-form">${token}${groups.misplaced.length && viewer?.allows("move") ? `<label class="check"><input type="checkbox" name="moves" value="1" id="stk-moves"${apply ? " checked" : ""}><span>Move misplaced items to <b>${e(String(s.location_name))}</b></span></label>` : ""}<p class="hint">Missing items stay where the catalog says they are. The report is kept in the stocktake history.</p><button class="btn btn-primary btn-wide" id="stk-done">${icon("check")} Finish stocktake</button></form>`;
	}
	const moved = Number(s.moves_applied);
	return html(
		out +
			"</main>" +
			(q.has("finished")
				? toast("Stocktake finished" + (moved ? ` · ${moved} item${moved === 1 ? "" : "s"} moved` : ""))
				: "") +
			pageEnd(shell),
	);
}
export async function stocktakePage(ctx: Ctx) {
	try {
		return await stocktake(ctx);
	} catch (err) {
		if (err instanceof UserError) return refused(ctx, err.status, err.message);
		throw err;
	}
}
