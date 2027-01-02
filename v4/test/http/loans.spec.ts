import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { listActivity } from "../../src/activity/log";
import { ActivityLogger } from "../../src/activity/logger";
import { changeLoan, loanInput } from "../../src/catalog/loans";
import { D1Sql } from "../../src/db/d1";
import { statement } from "../../src/db/sql";
import { resetSchema } from "../helpers/schema";

const today = "2026-06-15";
const history = new ActivityLogger(() => "alice", today + " 09:00:00");
it("checks borrower and both dates against the installation day", () => {
	expect(loanInput(" A\u0000B\nC ", "", "", today)).toEqual({ to: "AB C", at: today, due: null });
	expect(() => loanInput("  ", "", "", today)).toThrow("Enter who");
	expect(() => loanInput("A", "2025-02-29", "", today)).toThrow("valid date");
	expect(() => loanInput("A", "2026-06-16", "", today)).toThrow("future");
	expect(() => loanInput("A", "", "2026-06-14", today)).toThrow("before");
});
it("records transfers and only one concurrent return, rolls back refusal and keeps deleted history", async () => {
	const sql = new D1Sql(env.DB);
	await resetSchema(sql);
	await sql.batch([
		statement("CREATE TABLE uow_guard(ok INTEGER NOT NULL)"),
		statement(
			"CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,lent_to TEXT,lent_at TEXT,lent_due TEXT,updated_at TEXT)",
		),
		statement(
			"CREATE TABLE activity(id INTEGER PRIMARY KEY,item_id INTEGER,item_name TEXT,action TEXT,details TEXT,created_at TEXT,actor TEXT)",
		),
		statement("INSERT INTO items(id,name) VALUES(1,'Pencils')"),
	]);
	const lend = (name: string) =>
		changeLoan(sql, 1, today, history, loanInput(name, "2026-06-10", "2026-06-12", today));
	await lend("One");
	await lend("Two");
	const back = () => changeLoan(sql, 1, today, history, null);
	await Promise.all([back(), back()]);
	const rows = await listActivity(sql, 1);
	expect(rows.map((r) => r.action)).toEqual(["returned", "lent", "lent"]);
	expect(rows[0]?.details).toEqual({ from: "Two", days: 5 });
	expect(rows[1]?.details.before).toBe("One");
	expect(await listActivity(sql, 1, 1, 1)).toHaveLength(2);
	expect((await listActivity(sql, 1, 2, 2))[0]?.details.to).toBe("One");
	await sql.batch([
		statement(
			"CREATE TRIGGER reject_log BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'history unavailable'); END",
		),
	]);
	await expect(lend("Three")).rejects.toThrow("history unavailable");
	expect(await sql.all(statement("SELECT lent_to FROM items"))).toEqual([{ lent_to: null }]);
	await sql.batch([statement("DELETE FROM items")]);
	expect((await listActivity(sql, 1))[0]).toMatchObject({ exists: false, itemName: "Pencils" });
	await expect(back()).rejects.toMatchObject({ status: 404 });
});
