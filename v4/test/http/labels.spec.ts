import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { labelQr } from "../../src/catalog/label-qr";
import { sheet } from "../../src/catalog/labels";
import { D1Sql } from "../../src/db/d1";
import { statement } from "../../src/db/sql";
import { resetSchema } from "../helpers/schema";

it("keeps the selection order, prints each existing item once and caps selections", async () => {
	const sql = new D1Sql(env.DB);
	await resetSchema(sql);
	await sql.batch([
		statement("CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,location_id INTEGER)"),
		statement("CREATE TABLE locations(id INTEGER PRIMARY KEY,name TEXT)"),
		statement("INSERT INTO locations VALUES(2,'Box')"),
		statement("INSERT INTO items VALUES(1,'Pen',2),(2,'Paper',NULL)"),
	]);
	const select = (ids: string) => sheet(sql, "/labels", new URLSearchParams({ ids }));
	expect((await select("2,1,1,99,0,-1")).labels).toEqual([
		{ path: "/item/2", title: "Paper", sub: "" },
		{ path: "/item/1", title: "Pen", sub: "Box" },
	]);
	const ids = Array.from({ length: 500 }, (_, i) => i + 1).join(",");
	expect((await select(ids)).labels).toHaveLength(2);
	await expect(select(ids + ",501")).rejects.toThrow("at most 500");
	await expect(sheet(sql, "/item/99/label", new URLSearchParams())).rejects.toThrow("Item not found.");
});
it("encodes only the address and escapes the accessible name", () => {
	const svg = labelQr("https://app.getapotheke.com/item/1", '"<img>');
	expect(svg).toContain('aria-label="QR code for &quot;&lt;img&gt;"');
	expect(svg).toContain('viewBox="0 0 37 37"');
	expect(svg.split("<path")[1]).toEqual(
		labelQr("https://app.getapotheke.com/item/1", "other").split("<path")[1],
	);
	expect(svg.split("<path")[1]).not.toEqual(
		labelQr("https://app.getapotheke.com/item/2", "other").split("<path")[1],
	);
});
