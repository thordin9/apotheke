import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { applyBulk, selection } from "../../src/catalog/bulk";
import { saveItem } from "../../src/catalog/item-save";
import { D1Sql } from "../../src/db/d1";
import { GuardFailed } from "../../src/db/guard";
import { statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { applyUndo } from "../../src/undo/apply";
import { UndoTokens } from "../../src/undo/tokens";
import { resetSchema } from "../helpers/schema";

it("keeps bulk history, tags and undo atomic even if the last item changes", async () => {
	const sql = new D1Sql(env.DB);
	const now = "2026-06-15 09:00:00";
	await resetSchema(sql);
	expect(await prepareInstallation(sql, loadConfig({ SEED_DEFAULTS: "0" }), now)).toMatchObject({ ok: true });
	const history = new ActivityLogger(() => "alice", now);
	const tokens = new UndoTokens(sql, 30, now);
	for (const name of ["A", "B"])
		await saveItem({
			sql,
			existing: null,
			removeImage: false,
			now,
			history,
			input: { name, quantity: 1, location_id: null, category_id: null, notes: "" },
		});
	const read = () => selection(sql, [1, 2]);
	const rows = await read();
	const post = new Map([["tags", "Red,blue,RED"]]);
	const apply = (s: typeof rows, action: string) =>
		applyBulk(sql, s, action, post, "/?select=1", history, tokens);
	await sql.batch([statement("UPDATE items SET quantity=7 WHERE id=2")]);
	await expect(apply(rows, "delete")).rejects.toBeInstanceOf(GuardFailed);
	expect(await sql.all(statement("SELECT * FROM undo_tokens"))).toHaveLength(0);
	expect(await sql.all(statement("SELECT * FROM activity WHERE action='deleted'"))).toHaveLength(0);
	expect(await read()).toHaveLength(2);
	await apply(await read(), "tag_add");
	const tagged = await read();
	expect(tagged.map((r) => r.tags)).toEqual([
		["Red", "blue"],
		["Red", "blue"],
	]);
	expect(tagged[0]?.row.search).toContain("blue");
	post.set("tag_id", String(tagged[0]?.tagIds[0]));
	await apply(tagged, "tag_remove");
	const before = await read();
	expect(before[1]?.tags).toEqual(["blue"]);
	const token = await apply(before, "delete");
	expect(await read()).toHaveLength(0);
	await applyUndo(String(token), { sql, tokens, now, history });
	expect(await read()).toMatchObject([
		{ tags: ["blue"], row: { quantity: 1 } },
		{ tags: ["blue"], row: { quantity: 7 } },
	]);
}, 30000);
