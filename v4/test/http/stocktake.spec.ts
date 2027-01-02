import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { saveItem } from "../../src/catalog/item-save";
import { check, finish, resolve, start } from "../../src/catalog/stocktake";
import { D1Sql } from "../../src/db/d1";
import { statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { resetSchema } from "../helpers/schema";

it("resumes a subtree snapshot and rolls back moves, history and completion together", async () => {
	const sql = new D1Sql(env.DB);
	const now = "2026-06-15 09:00:00";
	await resetSchema(sql);
	expect(await prepareInstallation(sql, loadConfig({ SEED_DEFAULTS: "0" }), now)).toMatchObject({ ok: true });
	const history = new ActivityLogger(() => "alice", now);
	await sql.batch([
		statement(
			"INSERT INTO locations(id,name,name_key,sort_key,created_at,parent_id) VALUES(10,'House','house','house',?,NULL),(11,'Loft','loft','loft',?,10)",
			[now, now],
		),
	]);
	async function add(name: string, location_id: number | null) {
		await saveItem({
			sql,
			existing: null,
			removeImage: false,
			now,
			history,
			input: { name, quantity: 1, location_id, category_id: null, notes: "", tags: [], barcode: "111" },
		});
	}
	await add("tent", 11);
	const [id, again] = await Promise.all([start(sql, 10, now), start(sql, 10, now)]);
	expect(id).toBe(again);
	await add("later", 10);
	await add("drill", null);
	expect(await start(sql, 10, now)).toBe(id);
	expect(await sql.all(statement("SELECT item_name FROM stocktake_lines"))).toEqual([{ item_name: "tent" }]);
	await expect(resolve(sql, "111")).rejects.toMatchObject({ status: 409 });
	expect(await resolve(sql, "#3")).toBe(3);
	expect((await check(sql, id, 1, true, now)).state).toBe("found");
	expect((await check(sql, id, 1, false, now)).state).toBe("missing");
	expect((await check(sql, id, 3, true, now)).state).toBe("misplaced");
	expect((await check(sql, id, 3, false, now)).state).toBe("none");
	await check(sql, id, 3, true, now);
	const s = { id, location_id: 10 };
	await sql.batch([
		statement(
			"CREATE TRIGGER reject_move BEFORE UPDATE OF location_id ON items BEGIN SELECT RAISE(ABORT,'reject move'); END",
		),
	]);
	const close = () => finish(sql, s, "finish", true, now, "alice");
	await expect(close()).rejects.toThrow();
	expect(await sql.all(statement("SELECT status FROM stocktakes"))).toEqual([{ status: "open" }]);
	expect(await sql.all(statement("SELECT actor FROM activity WHERE action='moved'"))).toEqual([]);
	await sql.batch([statement("DROP TRIGGER reject_move")]);
	expect(await close()).toBe(1);
	await expect(close()).rejects.toMatchObject({ status: 409 });
	await expect(check(sql, id, 1, true, now)).rejects.toMatchObject({ status: 409 });
	expect(await sql.all(statement("SELECT actor FROM activity WHERE action='moved'"))).toEqual([
		{ actor: "alice" },
	]);
	expect(await sql.all(statement("SELECT location_id FROM items WHERE id=3"))).toEqual([{ location_id: 10 }]);
});
