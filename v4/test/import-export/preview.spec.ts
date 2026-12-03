// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The CSV import's dry run (plan §5 Phase 5 S5b, D255): `Imports::preview()` `:775-806` and `row()`'s
// `$sim` branch, against `tests/Modules/ImportExport/ImportPreviewTest.php` (3 methods) — the dry run
// answers as the real run would, writes nothing, and a done import is not previewed.
//
// The subject that matters most is the third: **nothing is written.** v3 achieves it by running the
// real `row()` inside a transaction it rolls back; v4 has no run-wide transaction (D228), so it runs
// `row()`'s `$sim` branch, in which every write is replaced by a stand-in id below 0. The case below
// counts every table a run could touch before and after, which is the only way to see the property.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { Imports, key } from "../../src/import-export/imports";
import { R2Blobs } from "../../src/platform/blobs";
import { CSV, HEADER, seedCatalogue } from "../helpers/imports";

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5b-preview-${n}`)) as unknown as InstallationStub,
	);
};

const NOW = new Date("2026-01-02T10:00:00Z");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const must = <T>(value: T | null): T => {
	if (value === null) {
		throw new Error("expected a row");
	}
	return value;
};

let sql: Sql;
let blobs: R2Blobs;
let imports: Imports;

const uploaded = async (text = CSV): Promise<number> =>
	imports.upload({ error: 0, size: bytes(text).length, name: "import.csv", bytes: bytes(text) });

const previewOf = async (id: number) => must(await imports.get(id));

beforeEach(async () => {
	sql = fresh();
	await runMigrations(sql);
	await seedCatalogue(sql);
	blobs = new R2Blobs(env.BLOBS, `default-s5b-preview-${n}`);
	imports = new Imports({
		sql,
		blobs,
		now: NOW,
		zone: "UTC",
		createMissing: true,
		actor: "ed",
		admin: false,
		guest: false,
	});
});

describe("Imports::preview", () => {
	it("answers what the run would do, row by row, without writing anything", async () => {
		const id = await uploaded();
		const before = await Promise.all(
			["items", "locations", "categories", "tags", "item_tags", "import_rows"].map(async (table) => [
				table,
				Number((await sql.all(statement(`SELECT COUNT(*) AS n FROM ${table}`)))[0]?.n ?? 0),
			]),
		);
		const imp = await previewOf(id);
		const run = await imports.preview(imp);

		// Six rows, v3's states, and the two refusals the file was written to provoke.
		expect(run.rows.map((row) => [row.line, row.state, row.name])).toEqual([
			[2, "new", "Lamp"],
			[3, "new", "Chair"],
			[4, "new", "Tent"],
			[5, "update", "Mug"],
			[6, "error", "Bottle"],
			[7, "same", "Mug"],
		]);
		expect(run.rows[4]?.error).toBe("Quantity “many” is not a whole number from 0 to 1,000,000.");
		expect([run.created, run.updated, run.unchanged, run.errors]).toEqual([3, 1, 1, 1]);
		// What a run would create: one path segment, one location, one category, three tags.
		expect(run.made).toEqual({
			location: ["Shelf 2", "Shed"],
			category: ["Garden"],
			tag: ["kitchen", "gift", "outdoor"],
		});
		expect(run.done_before).toBe(false);
		expect(run.committed).toBe(false);
		expect(run.skipped).toBe(0);

		// **Nothing was written**: every count is what it was, the upload is still `uploaded`, and its
		// stored file is still there.
		const after = await Promise.all(
			["items", "locations", "categories", "tags", "item_tags", "import_rows"].map(async (table) => [
				table,
				Number((await sql.all(statement(`SELECT COUNT(*) AS n FROM ${table}`)))[0]?.n ?? 0),
			]),
		);
		expect(after).toEqual(before);
		expect((await imports.get(id))?.status).toBe("uploaded");
		expect(await blobs.get(key(id))).not.toBeNull();
		// And the item the file updates is untouched: its quantity is still 3, not the row's 9.
		const item = await sql.all(statement("SELECT quantity FROM items WHERE id = 1"));
		expect(Number(item[0]?.quantity)).toBe(3);
	});

	it("previews nothing for a done import: done_before, and no rows at all", async () => {
		const id = await uploaded();
		await sql.batch([statement("UPDATE imports SET status = 'done' WHERE id = ?", [id])]);
		const run = await imports.preview(await previewOf(id));
		expect(run.done_before).toBe(true);
		expect(run.rows).toEqual([]);
		expect(run.errors).toBe(0);
	});

	it("finds what an earlier row made, so nothing is made twice", async () => {
		const id = await uploaded();
		const run = await imports.preview(await previewOf(id));
		// Rows 2 and 3 name the same path: `Shelf 2` is made by row 2 and **found** by row 3 through the
		// dry run's own map, which is why the made list has two entries and not three — and row 3 is
		// `new`, not an error.
		//
		// What this does *not* pin is the stand-in's literal value: v3 counts ids down from -1, and a
		// plant that offsets them by 1000 survives, because the number never reaches an answer — the map
		// is keyed by `fold(cleanLine(name))`, and `made` is deduped. The reuse is the behaviour; the
		// numbering is v3's implementation.
		expect(run.made.location).toEqual(["Shelf 2", "Shed"]);
		expect(run.rows[1]?.state).toBe("new");
	});

	it("starts a row's id lookup with the item an earlier row of the same run saved", async () => {
		// Row 4 changes item 1 to quantity 9; row 6 is that same line. The dry run keeps the saved item
		// in `sim.items`, so the second one compares against 9 and answers `same`, not `update` again.
		const id = await uploaded();
		const run = await imports.preview(await previewOf(id));
		const mug = run.rows.filter((row) => row.name === "Mug");
		expect(mug.map((row) => row.state)).toEqual(["update", "same"]);
		// Without the earlier row the same line is an `update` against the stored quantity of 3.
		const alone = `${HEADER}\n1,Mug,Garage,Kitchen,9,,,,,,,,,,\n`;
		const solo = await uploaded(alone);
		expect((await imports.preview(await previewOf(solo))).rows.map((row) => row.state)).toEqual(["update"]);
	});

	it("refuses what it cannot create when create is off, one sentence per row", async () => {
		const id = await uploaded();
		const imp = await previewOf(id);
		const run = await imports.preview({ ...imp, options: { create: false, skip_errors: false } });
		// Rows 2 and 3 name the unknown tag (row 3 reaches it after the location, so the tag is its
		// error too), row 4 the unknown tag `outdoor`; row 5's item is in known taxonomies, so it is an
		// `update`; row 6 matches it, so `same`. Four errors, nothing made.
		expect(run.errors).toBe(4);
		expect(run.created).toBe(0);
		expect(run.updated).toBe(1);
		expect(run.unchanged).toBe(1);
		expect(run.made).toEqual({ location: [], category: [], tag: [] });
		expect(run.rows.map((row) => row.state)).toEqual(["error", "error", "error", "update", "error", "same"]);
		expect(run.rows[0]?.error).toBe("Unknown tag “kitchen”.");
		expect(run.rows[2]?.error).toBe("Unknown tag “outdoor”.");
	});

	it("answers the stored file's 410 when the upload was swept", async () => {
		const id = await uploaded();
		const imp = await previewOf(id);
		await blobs.delete(key(id));
		let caught: unknown;
		try {
			await imports.preview(imp);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(UserError);
		expect((caught as UserError).status).toBe(410);
		expect((caught as UserError).message).toBe("The uploaded file is gone – upload it again.");
	});
});
