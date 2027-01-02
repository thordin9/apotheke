import { ActivityLogger } from "../activity/logger";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { validPhotoName } from "../backup/dump";
import { viewerOf } from "../control-panel/sections";
import { guard, isGuardFailure } from "../db/guard";
import { type Sql, statement } from "../db/sql";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { menu } from "../html/menu";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { cleanLine } from "../platform/text";
import { Calendar } from "./calendar";
import { expiryDate } from "./item-input";
import { itemViewFor, settingsFor, shellFor } from "./item-page";
import { refused } from "./item-save-page";

const date = (raw: string, label: string) => {
	try {
		return expiryDate(raw);
	} catch (error) {
		if (!(error instanceof UserError)) throw error;
		throw new UserError(`${label} must be a valid date (YYYY-MM-DD).`, 422);
	}
};

export function loanInput(to: string, start: string, end: string, today: string) {
	const at = date(start, "Lent date") ?? today;
	const due = date(end, "Due date");
	const borrower = cleanLine(
		to.replace(/\p{Cc}/gu, (c) => (/\s/u.test(c) ? " " : "")),
		100,
	);
	if (!borrower) throw new UserError("Enter who you lent it to.", 422);
	if (at > today) throw new UserError("The lent date cannot be in the future.", 422);
	if (due !== null && due < at) throw new UserError("The due date cannot be before the lent date.", 422);
	return { to: borrower, at, due };
}

export async function changeLoan(
	sql: Sql,
	id: number,
	today: string,
	history: ActivityLogger,
	input: ReturnType<typeof loanInput> | null,
) {
	const [row] = await sql.all(statement("SELECT name,lent_to,lent_at,lent_due FROM items WHERE id=?", [id]));
	if (!row) throw new UserError("Item not found.", 404);
	if (!input && row.lent_to === null) return;
	const steps = [
		guard(
			"NOT EXISTS (SELECT 1 FROM items WHERE id=? AND name=? AND lent_to IS ? AND lent_at IS ? AND lent_due IS ?)",
			[id, row.name, row.lent_to, row.lent_at, row.lent_due],
		),
		statement("UPDATE items SET lent_to=?,lent_at=?,lent_due=?,updated_at=? WHERE id=?", [
			input?.to ?? null,
			input?.at ?? null,
			input?.due ?? null,
			history.now,
			id,
		]),
	];
	history.queue(steps, {
		itemId: id,
		itemName: String(row.name),
		action: input ? "lent" : "returned",
		details: input
			? {
					to: input.to,
					at: input.at,
					...(input.due ? { due: input.due } : {}),
					...(row.lent_to !== null ? { before: row.lent_to } : {}),
				}
			: {
					from: row.lent_to,
					days: Math.abs(Date.parse(today) - Date.parse(String(row.lent_at ?? today))) / 86400000,
				},
	});
	try {
		await sql.batch(steps);
	} catch (err) {
		if (!isGuardFailure(err)) throw err;
		if (!input) {
			const [current] = await sql.all(statement("SELECT lent_to FROM items WHERE id=?", [id]));
			if (current?.lent_to === null) return;
		}
		throw new UserError("This item was changed by someone else. Try again.", 409);
	}
}

export async function lending(ctx: Ctx): Promise<Response> {
	const sql = ctx.session.sql;
	const clock = clockFrom(ctx.config.appClock);
	const values = await (await settingsFor(ctx)).values();
	const calendar = new Calendar(
		clock.now(),
		String(values.timezone ?? "UTC"),
		Number(values.expiry_soon_days ?? 30),
	);
	const today = calendar.today();
	if (ctx.path !== "/lent") {
		const id = Number(ctx.path.split("/")[2]);
		const history = new ActivityLogger(() => ctx.actor?.username || null, clock.stamp());
		try {
			const input = ctx.path.endsWith("/lend")
				? loanInput(
						ctx.post.get("lent_to") ?? "",
						ctx.post.get("lent_at") ?? "",
						ctx.post.get("lent_due") ?? "",
						today,
					)
				: null;
			await changeLoan(sql, id, today, history, input);
		} catch (error) {
			if (error instanceof UserError) return refused(ctx, error.status, error.message);
			throw error;
		}
		return redirectTo(ctx, ctx.post.get("back") === "/lent" ? "/lent" : `/item/${id}#lending`);
	}
	const rows = await sql.all(
		statement(
			"SELECT id,name,image,lent_to,lent_at,lent_due FROM items WHERE lent_to IS NOT NULL ORDER BY lent_due IS NULL,lent_due,lent_at,id",
		),
	);
	const token = await ctx.session.ensureToken();
	const shell = shellFor(ctx);
	const view = itemViewFor(ctx, values, calendar);
	let late = 0;
	const list = rows
		.map((row) => {
			const overdue = row.lent_due !== null && String(row.lent_due) < today;
			if (overdue) late++;
			const image = validPhotoName(row.image)
				? `<img src="/media/thumb/${e(row.image)}" alt="" loading="lazy">`
				: icon("box");
			const due =
				row.lent_due === null
					? "No due date"
					: (overdue ? "Overdue · was due " : "Due ") + e(view.date(String(row.lent_due)));
			const name = e(String(row.name));
			return `<li class="lent${overdue ? " is-overdue" : ""}">
 <a class="lent-main" href="/item/${Number(row.id)}"><span class="lent-img">${image}</span>
 <span class="lent-text"><b>${name}</b>
 <span>${e(String(row.lent_to))} · since ${e(view.date(String(row.lent_at)))}</span>
 <span class="lent-due">${due}</span></span></a>
 <form method="post" action="/item/${Number(row.id)}/return"><input type="hidden" name="csrf" value="${e(token)}"><input type="hidden" name="back" value="/lent">
 <button class="btn btn-sm" aria-label="Mark ${name} as returned">${icon("undo")} Returned</button></form></li>`;
		})
		.join("");
	const summary = rows.length
		? `${rows.length} item${rows.length === 1 ? "" : "s"} out${late ? ` · <b class="late">${late} overdue</b>` : ""}`
		: "Nothing is lent out right now.";
	return html(
		pageStart(shell, "Lent out", "page-lent") +
			`<header class="top top-simple"><div class="bar">
 <a class="btn btn-ghost btn-round" href="/" aria-label="Back">${icon("back")}</a>
 <h1 class="title-sm">Lent out</h1><span class="spacer"></span>${menu(shell, viewerOf(ctx))}
 </div></header>
 <main class="wrap narrow"><p class="lead" id="lent-summary">${summary}</p>
 ${list ? `<ul class="lentlist" id="lentlist">${list}</ul>` : ""}</main>` +
			pageEnd(shell),
	);
}
