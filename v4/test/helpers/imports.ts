// The catalogue and the `imports` rows the CSV fixtures were captured against (S5b, D255).
//
// The capture ran on a **seeded** v3 install (`gen-imports-fixture.sh` runs `apotheke:migrate` and
// `apotheke:seed`), so the replay has to start from the same rows or every dry run would report
// different `made` lists. The starter rows are `seed_defaults()`'s (`modules/Migrations/
// LegacyFunctions.php:245-268`, read at `5d65939e^`): six locations, ten categories, one default
// each; `sort_key` is `Text::natkey()`, `name_key` is `Text::fold()`.
//
// `imports-fixture-state.php` adds what the API cannot make: a tag that exists (so a row's other tags
// are "made"), item 1 (the row two CSV lines address by id), a finished import, an upload whose file
// was swept, and another account's upload.

import { natKey } from "../../src/db/natural-key";
import { type Sql, statement } from "../../src/db/sql";
import { key } from "../../src/import-export/imports";
import type { Blobs } from "../../src/platform/blobs";
import { fold } from "../../src/platform/text";

/** `SEED_LOCATIONS` and `SEED_CATEGORIES`. */
export const SEED_LOCATIONS = ["Box 1", "Living room", "Kitchen", "Garage", "Basement", "Attic"];
export const SEED_CATEGORIES = [
	"General",
	"Tools",
	"Electronics",
	"Kitchen",
	"Documents",
	"Hobby",
	"Clothing",
	"Shoes",
	"Books",
	"Lighting",
];

/** The upload's bytes, exactly as `gen-imports-fixture.sh` wrote them. */
export const HEADER =
	"id,name,location,category,quantity,notes,tags,value,purchase_date,serial,barcode,min_qty,expires_on,lent_to,lent_due";
export const CSV_ROWS = [
	",Lamp,Garage › Shelf 2,Kitchen,3,working lamp,kitchen;gift,12.50,2025-12-01,SN1,4006381333931,2,2027-01-01,,",
	",Chair,Garage > Shelf 2,Kitchen,1,,kitchen,,,SN2,,,,,",
	",Tent,Shed,Garden,2,,camping;outdoor,99.90,,,,,,,",
	"1,Mug,Garage,Kitchen,9,,,,,,,,,,",
	",Bottle,,,many,,,,,,,,,,",
	"1,Mug,Garage,Kitchen,9,,,,,,,,,,",
];
export const CSV = `${[HEADER, ...CSV_ROWS].join("\n")}\n`;

/**
 * The seed's catalogue — the capture's ids 1..6 and 1..10, in `SEED` order — plus the tag and the
 * item `imports-fixture-state.php` adds.
 *
 * A v4 install now seeds the same sixteen rows itself (`seedStarterData()`, plan S2.1d-h), so this
 * function states them with their ids rather than depending on whether the install ran: the API
 * replay clears the tables first, and a database that already holds the seed would otherwise collide
 * on `name_key` and on the partial unique index over `is_default`. Clearing also resets the id
 * sequence, so the ids below are the capture's and not "whatever came next".
 */
export const seedCatalogue = async (sql: Sql): Promise<void> => {
	const names = (table: string, list: readonly string[], defaultName: string) =>
		list.map((name, i) =>
			statement(
				`INSERT INTO ${table} (id, name, name_key, sort_key, is_default, created_at)
				 VALUES (?,?,?,?,?, '2026-01-02 10:00:00')`,
				[i + 1, name, fold(name), natKey(name), name === defaultName ? 1 : 0],
			),
		);
	await sql.batch([
		statement("DELETE FROM locations"),
		statement("DELETE FROM categories"),
		statement("DELETE FROM sqlite_sequence WHERE name IN ('locations','categories')"),
		...names("locations", SEED_LOCATIONS, "Box 1"),
		...names("categories", SEED_CATEGORIES, "General"),
		statement(
			"INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (1,?,?,?,'2026-01-02 10:00:00')",
			["camping", fold("camping"), natKey("camping")],
		),
	]);
	// Item 1, `Mug` in Garage / Kitchen at quantity 3 — `imports-fixture-state.php`'s `catalogue`.
	// Both lookups read the rows inserted above (Garage 4, Kitchen 3), which is also what the capture
	// addressed: the fixture was made on a seeded install, so its ids are the seed's.
	const garage = (
		await sql.all(statement("SELECT id FROM locations WHERE name_key = ?", [fold("Garage")]))
	)[0];
	const kitchen = (
		await sql.all(statement("SELECT id FROM categories WHERE name_key = ?", [fold("Kitchen")]))
	)[0];
	await sql.batch([
		statement(
			`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
			 VALUES (1,?,?,?,3,'',NULL,?, '2026-01-02 10:00:00', '2026-01-02 10:00:00', ?)`,
			["Mug", garage?.id ?? null, kitchen?.id ?? null, fold("Mug"), natKey("Mug")],
		),
	]);
};

/** `imports-fixture-state.php rows`: 2 finished, 3 swept, 4 another account's. */
export const seedImportRows = async (
	sql: Sql,
	blobs: Blobs,
	/** The row's `created_at`: the S5b capture's clock, or the pinned one an S5c-2 capture stores. */
	at = "2026-01-02 10:00:00",
): Promise<void> => {
	const mapping = JSON.stringify([...Array(15).keys()].map((i) => HEADER.split(",")[i]));
	const options = JSON.stringify({ create: true, skip_errors: false });
	const tiny = `${HEADER}\n,Mug,Garage,Kitchen,3,,,,,,,,,,\n`;
	const row = (
		id: number,
		name: string,
		status: string,
		actor: string,
		result: string | null,
		finished: string | null,
	) =>
		statement(
			`INSERT INTO imports (id, file_name, status, total_rows, mapping, options, result, actor, created_at, finished_at)
			 VALUES (?,?,?,1,?,?,?,?, ?, ?)`,
			[id, name, status, mapping, options, result, actor, at, finished],
		);
	await sql.batch([
		row(
			2,
			"imported.csv",
			"done",
			"admin",
			JSON.stringify({
				created: 1,
				updated: 0,
				unchanged: 0,
				skipped: 0,
				made: { location: [], category: [], tag: [] },
			}),
			at,
		),
		row(3, "swept.csv", "uploaded", "admin", null, null),
		row(4, "theirs.csv", "uploaded", "eli", null, null),
	]);
	await blobs.put(key(2), tiny);
	await blobs.put(key(4), tiny);
	// 3's file is deliberately absent: that is what `rows()` answers 410 for.
};
