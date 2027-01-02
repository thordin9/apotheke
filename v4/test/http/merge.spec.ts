import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { selection } from "../../src/catalog/bulk";
import { saveItem } from "../../src/catalog/item-save";
import { combine, preview } from "../../src/catalog/merge";
import { D1Sql } from "../../src/db/d1";
import { GuardFailed } from "../../src/db/guard";
import { statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { resetSchema } from "../helpers/schema";

it("rejects stale quantities and transfers media, history and missing fields exactly once", async () => {
	const sql = new D1Sql(env.DB);
	const now = "2026-06-15 09:00:00";
	await resetSchema(sql);
	expect(await prepareInstallation(sql, loadConfig({ SEED_DEFAULTS: "0" }), now)).toMatchObject({ ok: true });
	const history = new ActivityLogger(() => "alice", now);
	for (const name of ["a", "b"])
		await saveItem({
			sql,
			existing: null,
			removeImage: false,
			now,
			history,
			newImage: name.repeat(32) + ".jpg",
			input: {
				name,
				quantity: 1,
				location_id: null,
				category_id: null,
				notes: name,
				tags: [name],
				serial: name === "a" ? "HT-9" : "",
			},
		});
	await sql.batch([
		statement("UPDATE items SET lent_to='Alex', favourite=1 WHERE id=1"),
		statement(
			"INSERT INTO item_attachments(item_id,file,name,mime,size,created_at) VALUES(1,?,'one.pdf','application/pdf',32,?)",
			["c".repeat(32) + ".pdf", now],
		),
	]);
	const plan = async () => {
		const [src, dst] = await selection(sql, [1, 2]);
		if (!src || !dst) throw Error("missing rows");
		expect(() => preview(src, src)).toThrow("different item");
		return preview(src, dst);
	};
	const stale = await plan();
	await sql.batch([statement("UPDATE items SET quantity=7 WHERE id=2")]);
	await expect(combine(sql, stale, history)).rejects.toBeInstanceOf(GuardFailed);
	const current = await plan();
	await combine(sql, current, history);
	await expect(combine(sql, current, history)).rejects.toBeInstanceOf(GuardFailed);
	const rows = await selection(sql, [1, 2]);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.row).toMatchObject({
		id: 2,
		quantity: 8,
		notes: "b\n\na",
		serial: "HT-9",
		lent_to: "Alex",
		favourite: 1,
	});
	expect(rows[0]?.tags).toEqual(["a", "b"]);
	expect(rows[0]?.attachments).toHaveLength(1);
	expect(rows[0]?.photos.map((p) => p.file)).toEqual(["b".repeat(32) + ".jpg", "a".repeat(32) + ".jpg"]);
	expect(await sql.all(statement("SELECT item_id FROM activity WHERE item_id=1"))).toHaveLength(0);
	expect(await sql.all(statement("SELECT item_id FROM activity WHERE action='merged'"))).toEqual([
		{ item_id: 2 },
	]);
}, 30000);
