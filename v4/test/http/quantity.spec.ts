import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { adjustQuantity } from "../../src/catalog/quantity";
import { D1Sql } from "../../src/db/d1";
import { statement } from "../../src/db/sql";
import { resetSchema } from "../helpers/schema";

const db = new D1Sql(env.DB);
const history = new ActivityLogger(() => "alice", "2026-06-15 09:00:00");
const adjust = (n: number) => adjustQuantity(db, 1, n, history);
beforeEach(async () => {
	await resetSchema(db);
	await db.batch([
		statement("CREATE TABLE uow_guard(ok INTEGER NOT NULL)"),
		statement(
			"CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,quantity INTEGER,min_qty INTEGER,updated_at TEXT)",
		),
		statement(
			"CREATE TABLE activity(item_id INTEGER,item_name TEXT,action TEXT,details TEXT,created_at TEXT,actor TEXT)",
		),
		statement("INSERT INTO items VALUES(1,'Pencils',0,1,NULL)"),
	]);
});
it("clamps changes and never logs a no-op or a missing item", async () => {
	expect(await adjustQuantity(db, 2, 1, history)).toBeNull();
	expect(await adjust(-1)).toEqual({ quantity: 0, low: true });
	expect(await adjust(1234)).toEqual({ quantity: 1000, low: false });
	expect(await adjust(-999)).toEqual({ quantity: 1, low: true });
	expect(await db.all(statement("SELECT actor,details FROM activity ORDER BY rowid"))).toEqual([
		{ actor: "alice", details: '{"from":0,"to":1000}' },
		{ actor: "alice", details: '{"from":1000,"to":1}' },
	]);
});
it("serializes concurrent increments and rolls back a failed activity write", async () => {
	await Promise.all([adjust(1), adjust(1), adjust(1), adjust(1)]);
	expect(await db.all(statement("SELECT details FROM activity ORDER BY rowid"))).toEqual(
		[0, 1, 2, 3].map((from) => ({ details: JSON.stringify({ from, to: from + 1 }) })),
	);
	await db.batch([
		statement(
			"CREATE TRIGGER reject_log BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'history unavailable'); END",
		),
	]);
	await expect(adjust(1)).rejects.toThrow("history unavailable");
	expect(await db.all(statement("SELECT quantity FROM items"))).toEqual([{ quantity: 4 }]);
});
