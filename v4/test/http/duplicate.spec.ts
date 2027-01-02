import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { copyPhoto } from "../../src/catalog/duplicate";
import { saveItem } from "../../src/catalog/item-save";
import { D1Sql } from "../../src/db/d1";
import { installQuotas } from "../../src/db/quotas";
import { statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { prepareInstallation } from "../../src/readiness";
import { MemoryBlobs } from "../helpers/blobs";
import { resetSchema } from "../helpers/schema";

const source = "a".repeat(32) + ".jpg";
const dest = "b".repeat(32) + ".jpg";
const original = "c".repeat(64) + ".png";
it("gives a copied photo independent image, thumbnail and original pointer keys", async () => {
	const store = new MemoryBlobs();
	await store.put("images/" + source, "full");
	await store.put("thumbs/" + source, "small");
	await store.put("originals/map/" + source.slice(0, 32), original);
	await store.put("originals/" + original, "camera");
	await copyPhoto(store, source, dest);
	for (const prefix of ["images/", "thumbs/", "originals/map/"]) {
		const key = (name: string) => prefix + (prefix === "originals/map/" ? name.slice(0, 32) : name);
		const expected = await store.get(key(source));
		await store.delete(key(source));
		expect(await store.get(key(dest))).toEqual(expected);
	}
	await expect(copyPhoto(store, "../bad", dest)).rejects.toMatchObject({ status: 422 });
	await expect(copyPhoto(store, source, dest)).rejects.toMatchObject({ status: 422 });
});
it("rolls back a copied item and all photo rows if any photo exceeds the quota", async () => {
	const sql = new D1Sql(env.DB);
	const now = "2026-06-15 09:00:00";
	await resetSchema(sql);
	expect(await prepareInstallation(sql, loadConfig({ SEED_DEFAULTS: "0" }), now)).toMatchObject({ ok: true });
	await installQuotas(sql, { photos: { hard: 1 } });
	await expect(
		saveItem({
			sql,
			existing: null,
			removeImage: false,
			now,
			history: new ActivityLogger(() => null, now),
			input: {
				name: "Copy",
				quantity: 1,
				location_id: null,
				category_id: null,
				notes: "",
				copied_from: "Source",
			},
			newImage: source,
			additionalImages: [dest],
		}),
	).rejects.toMatchObject({ status: 422 });
	for (const table of ["items", "item_photos", "activity", "uow_refs"])
		expect(await sql.all(statement(`SELECT * FROM ${table}`))).toHaveLength(0);
}, 30000);
