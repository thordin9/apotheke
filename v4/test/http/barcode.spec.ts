import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { barcodeTarget } from "../../src/catalog/barcode";
import { D1Sql } from "../../src/db/d1";
import { statement } from "../../src/db/sql";
import { allowedMethods, matchRoute } from "../../src/http/route-table";
import { resetSchema } from "../helpers/schema";

it("keeps the generated permission and allowed methods for any barcode suffix", () => {
	for (const path of ["/barcode/ABC", "/barcode/a%2Fb", "/barcode/part/2", "/barcode/"]) {
		for (const method of ["GET", "HEAD"]) {
			expect(matchRoute(method, path)).toMatchObject({ name: "barcode/lookup", permission: "view" });
		}
		expect(allowedMethods(path)).toEqual(["GET", "HEAD"]);
		expect(matchRoute("POST", path)).toBeNull();
	}
	expect(matchRoute("GET", "/barcode")).toMatchObject({ name: "barcode", permission: "view" });
	expect(matchRoute("GET", "/barcodes/ABC")).toBeNull();
});

it("distinguishes blank, missing, unique and shared codes and encodes the redirect", async () => {
	const sql = new D1Sql(env.DB);
	await resetSchema(sql);
	await sql.batch([statement("CREATE TABLE items(id INTEGER PRIMARY KEY,barcode TEXT)")]);
	expect(await barcodeTarget(sql, "  ")).toBe("/barcode");
	const code = "A/B?x=3&y=%2F";
	const add = statement("INSERT INTO items(barcode) VALUES(?)", [code]);
	expect(await barcodeTarget(sql, code)).toBe("/new?barcode=A%2FB%3Fx%3D3%26y%3D%252F");
	await sql.batch([add]);
	expect(await barcodeTarget(sql, " A /B?x=3&y=%2F ")).toBe("/item/1");
	expect(await barcodeTarget(sql, "A/B")).toBe("/new?barcode=A%2FB");
	await sql.batch([add]);
	expect(await barcodeTarget(sql, code)).toBe("/?q=A%2FB%3Fx%3D3%26y%3D%252F");
});
