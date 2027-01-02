import { ActivityLogger } from "../activity/logger";
import { redirectTo } from "../auth/session-routes";
import { guard, isGuardFailure } from "../db/guard";
import { type Sql, statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { clockFrom } from "../platform/clock";
import { refused, wantsJson } from "./item-save-page";

// Retry only an aborted compare-and-swap. A transport error may follow a commit.
export async function adjustQuantity(sql: Sql, id: number, delta: number, history: ActivityLogger) {
	const change = Math.max(-1000, Math.min(1000, delta));
	for (let attempt = 0; attempt < 16; attempt++) {
		const [item] = await sql.all(statement("SELECT name, quantity, min_qty FROM items WHERE id = ?", [id]));
		if (!item) return null;
		const from = Number(item.quantity);
		const to = Math.max(0, from + change);
		const result = { quantity: to, low: item.min_qty !== null && to <= Number(item.min_qty) };
		if (to === from) return result;
		const steps = [
			guard("NOT EXISTS (SELECT 1 FROM items WHERE id = ? AND quantity = ? AND name = ? AND min_qty IS ?)", [
				id,
				from,
				item.name,
				item.min_qty,
			]),
			statement("UPDATE items SET quantity = ?, updated_at = ? WHERE id = ?", [to, history.now, id]),
		];
		history.queue(steps, {
			itemId: id,
			itemName: String(item.name),
			action: "quantity",
			details: { from, to },
		});
		try {
			await sql.batch(steps);
			return result;
		} catch (error) {
			if (!isGuardFailure(error)) throw error;
		}
	}
	return "conflict";
}

export async function quantityPage(ctx: Ctx): Promise<Response> {
	const id = Number(ctx.path.split("/")[2]);
	const delta = Number.parseInt(ctx.post.get("delta") ?? "", 10) || 0;
	const history = new ActivityLogger(
		() => ctx.actor?.username || null,
		clockFrom(ctx.config.appClock).stamp(),
	);
	const result = await adjustQuantity(ctx.session.sql, id, delta, history);
	if (!result) return refused(ctx, 404, "Item not found.");
	if (result === "conflict") return refused(ctx, 409, "This item was changed by someone else. Try again.");
	if (!wantsJson(ctx)) return redirectTo(ctx, `/item/${id}`);
	return Response.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } });
}
