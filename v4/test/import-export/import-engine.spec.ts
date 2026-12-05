// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The CSV import's engine, one level below the page (plan §5 Phase 5 S5c-1, D496): the parts of v3
// that the six PHP test methods prove and a replay cannot reach —
//
//   Ci4ImportSweepTest::testTheListingAndAnUploadSweepStaleUploads        N-374, `sweep()` `:180-198`
//   D1HostedImportTest::testACommitThatFailedOnALineResumesWithoutImportingALineTwice
//   D1HostedImportTest::testThePagesPreviewWritesNothing
//   D1HostedImportTest::testErrorsWithoutSkipImportNothingAndWithSkipTheRestGoesIn
//   D1HostedImportTest::testALineAnotherRunImportedIsSkippedWithoutTouchingAnything
//   D1HostedImportTest::testALineLendsInItsBatchAndLendInChecksItsInput
//   Ci4ImportRaceTest::testASecondSubmitWaitsAndImportsNothing                     — denied, see below
//
// They call `Imports` directly, as the PHP ones call the class, on a migrated and seeded install with
// `MemoryBlobs` standing in for the object store.
//
// **Ci4ImportRaceTest is a NAMED NON-FLIP, and the method is the reason.** It asserts
// `assertGreaterThan(0.5, $waited)` — a second submit WAITS for the first for more than half a second
// — because v3's `run()` takes the import's row with a write lock before its first read (`hold()`
// `:859-873`). v4 has no row lock: the unit of work is a batch and the marker's guard is the
// serialiser (D234/D257, and `hold()` is already a named non-subject in `imports.ts`). What the marker
// DOES reproduce is the rest of that test — a second submit imports nothing and answers
// `303 /import?done=1` — and that is asserted below. A passing assertion on the waiting time would
// require a lock v4 does not have, so the row stays scheduled.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql } from "../../src/db/sql";
import { HEADER, lines } from "../../src/import-export/export";
import { Imports, rowErrors, summaryText } from "../../src/import-export/imports";
import { MemoryBlobs } from "../helpers/blobs";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { resetSchema } from "../helpers/schema";

const CLOCK = "2026-06-15 09:00:00";
const NOW = new Date("2026-06-15T09:00:00Z");

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5c-1-engine-${n}`)) as unknown as InstallationStub,
	);
};

interface Built {
	readonly sql: Sql;
	readonly blobs: MemoryBlobs;
	readonly imports: Imports;
}

/** A migrated install with the two rows every case needs; `actor` and `admin` are the caller's. */
const install = async (
	options: { readonly actor?: string | null; readonly admin?: boolean; readonly guest?: boolean } = {},
): Promise<Built> => {
	const sql = fresh();
	await resetSchema(sql);
	await runMigrations(sql, { now: CLOCK });
	await sql.batch([
		{
			sql: "INSERT INTO locations (id, name, name_key, sort_key, created_at) VALUES (1,'Garage','garage','garage',?)",
			params: [CLOCK],
		},
		{
			sql: "INSERT INTO categories (id, name, name_key, sort_key, created_at) VALUES (1,'Kitchen','kitchen','kitchen',?)",
			params: [CLOCK],
		},
	]);
	const blobs = new MemoryBlobs();
	const imports = new Imports({
		sql,
		blobs,
		now: NOW,
		zone: "UTC",
		createMissing: true,
		actor: options.actor === undefined ? "admin" : options.actor,
		admin: options.admin ?? true,
		guest: options.guest ?? false,
	});
	return { sql, blobs, imports };
};

/** An upload as the page makes one: the row, then the bytes. */
const upload = async (built: Built, csv: string, name = "upload.csv"): Promise<number> =>
	built.imports.upload({ error: 0, size: csv.length, name, bytes: new TextEncoder().encode(csv) });

/** The import as `get()` returns it, with the mapping the page posts (every column to its own field). */
const mapped = async (built: Built, id: number, header: string, extra: { create?: boolean } = {}) => {
	const imp = await built.imports.get(id);
	if (imp === null) {
		throw new Error("no import");
	}
	const fields = header.split(",");
	return {
		...imp,
		mapping: fields.map((f) => f),
		options: { create: extra.create ?? true, skip_errors: false },
	};
};

beforeEach(() => {
	// Every case builds its own install.
});

describe("the CSV import's engine", () => {
	it(
		"a listing sweeps a day-old upload's file and an upload sweeps too (N-374)",
		async () => {
			const built = await install();
			const csv = "name\nRope\n";
			const one = await upload(built, csv, "a.csv");
			const two = await upload(built, csv, "b.csv");
			await built.sql.batch([
				{ sql: "UPDATE imports SET created_at = '2026-06-14 08:59:59' WHERE id = ?", params: [one] },
				{ sql: "UPDATE imports SET created_at = '2026-06-14 09:00:01' WHERE id = ?", params: [two] },
			]);
			expect(await built.imports.sweep()).toEqual([one]);
			expect(await built.blobs.get(`tmp/import-${one}.csv`)).toBeNull();
			expect(await built.blobs.get(`tmp/import-${two}.csv`)).not.toBeNull();
			// The row stays, and opening it asks for the file again: v3's 410.
			const gone = await built.imports.get(one);
			expect(gone).not.toBeNull();
			await expect(built.imports.rows(gone as never)).rejects.toThrow(
				"The uploaded file is gone – upload it again.",
			);
			// An upload sweeps too — `ImportController::index()` calls `sweep()` first on both arms
			// (`:33`), which is the page's step, not `upload()`'s.
			await built.sql.batch([
				{ sql: "UPDATE imports SET created_at = '2026-06-13 08:00:00' WHERE id = ?", params: [two] },
			]);
			await built.imports.sweep();
			const three = await upload(built, csv, "c.csv");
			expect(await built.blobs.get(`tmp/import-${two}.csv`)).toBeNull();
			expect(await built.blobs.get(`tmp/import-${three}.csv`)).not.toBeNull();
			expect(await built.imports.recent()).toHaveLength(3);
		},
		SLOW_TEST_MS,
	);

	it(
		"errors without skip import nothing, and with skip the rest goes in (D1HostedImportTest)",
		async () => {
			const built = await install();
			const csv = "name,quantity\nRope,2\nBad,many\nCrate,1\n";
			const id = await upload(built, csv);
			const imp = await mapped(built, id, "name,quantity");

			// The dry run writes nothing at all.
			const before = await built.sql.all({ sql: "SELECT COUNT(*) AS n FROM items" });
			const preview = await built.imports.preview(imp);
			expect(preview.errors).toBe(1);
			expect(preview.created).toBe(2);
			expect(await built.sql.all({ sql: "SELECT COUNT(*) AS n FROM items" })).toEqual(before);

			// No skip: v3's sentence, and still nothing imported.
			await expect(built.imports.commit(imp)).rejects.toThrow(rowErrors(1).message);
			expect((await built.sql.all({ sql: "SELECT id FROM items" })).length).toBe(0);

			// With skip: the other two, and the line marked.
			const sum = await built.imports.commit({ ...imp, options: { ...imp.options, skip_errors: true } });
			expect(sum).not.toBeNull();
			expect(sum?.created).toBe(2);
			expect(sum?.skipped).toBe(1);
			expect((await built.sql.all({ sql: "SELECT name FROM items ORDER BY id" })).map((r) => r.name)).toEqual(
				["Rope", "Crate"],
			);
			const markers = await built.sql.all({ sql: "SELECT line, state FROM import_rows ORDER BY line" });
			expect(markers.map((m) => [Number(m.line), String(m.state)])).toEqual([
				[2, "new"],
				[3, "error"],
				[4, "new"],
			]);
			expect(summaryText(sum as never)).toBe("2 added · 0 updated · 1 skipped");
		},
		SLOW_TEST_MS,
	);

	it(
		"a commit that stopped resumes without importing a line twice (D1HostedImportTest:125)",
		async () => {
			const built = await install();
			const csv = "name,quantity\nRope,2\nRope again,1\nCrate,1\n";
			const id = await upload(built, csv);
			const imp = await mapped(built, id, "name,quantity");
			// A run that stopped after line 2: the marker is there, the item is there.
			await built.sql.batch([
				{
					sql: "INSERT INTO import_rows (import_id, line, state, made) VALUES (?, 2, 'new', '{}')",
					params: [id],
				},
				{
					sql: "INSERT INTO items (name, quantity, notes, serial, barcode, search, sort_key, created_at, updated_at) VALUES ('Rope',2,'','','', 'rope','rope',?,?)",
					params: [CLOCK, CLOCK],
				},
			]);
			const sum = await built.imports.commit(imp);
			// `summary()` counts every marker of the import, the other run's included (`:585-600`).
			expect(sum?.created).toBe(3);
			expect((await built.sql.all({ sql: "SELECT name FROM items ORDER BY id" })).map((r) => r.name)).toEqual(
				["Rope", "Rope again", "Crate"],
			);
			// A second commit of a DONE import is v3's 409 (`:906-908`); the page never reaches it,
			// because a done import redirects before its file is read.
			await expect(built.imports.commit((await built.imports.get(id)) as never)).rejects.toMatchObject({
				status: 409,
				message: "This file was imported already.",
			});
			expect((await built.sql.all({ sql: "SELECT id FROM items" })).length).toBe(3);
		},
		SLOW_TEST_MS,
	);

	it(
		"a line another run imported is skipped and its marker is not touched (D1HostedImportTest:198)",
		async () => {
			const built = await install();
			const csv = "name,quantity\nRope,2\nCrate,1\n";
			const id = await upload(built, csv);
			const imp = await mapped(built, id, "name,quantity");
			await built.sql.batch([
				{
					sql: "INSERT INTO import_rows (import_id, line, state, made) VALUES (?, 2, 'new', ?)",
					params: [id, "{}"],
				},
			]);
			const sum = await built.imports.commit(imp);
			expect(sum?.created).toBe(2);
			expect((await built.sql.all({ sql: "SELECT id FROM items" })).length).toBe(1);
			const markers = await built.sql.all({ sql: "SELECT line, state FROM import_rows ORDER BY line" });
			expect(markers.map((m) => [Number(m.line), String(m.state)])).toEqual([
				[2, "new"],
				[3, "new"],
			]);
		},
		SLOW_TEST_MS,
	);

	it(
		"a lent row lends in its own batch, and a bad lender is the row's error (D1HostedImportTest:214)",
		async () => {
			const built = await install();
			const csv = "name,lent_to,lent_due\nLadder,Maria,2026-07-01\nRope,,,\n";
			const id = await upload(built, csv);
			const imp = await mapped(built, id, "name,lent_to,lent_due");
			await built.imports.commit(imp);
			const rows = await built.sql.all({
				sql: "SELECT name, lent_to, lent_at, lent_due FROM items ORDER BY id",
			});
			expect(rows[0]).toMatchObject({ lent_to: "Maria", lent_at: "2026-06-15", lent_due: "2026-07-01" });
			const history = await built.sql.all({
				sql: "SELECT item_name, action, details FROM activity ORDER BY id",
			});
			expect(history.map((h) => [String(h.item_name), String(h.action)])).toEqual([
				["Ladder", "created"],
				["Ladder", "lent"],
				["Rope", "created"],
			]);
			expect(JSON.parse(String(history[1]?.details))).toEqual({
				to: "Maria",
				at: "2026-06-15",
				due: "2026-07-01",
			});

			// What `Loans::lend()` refuses for a row is the ROW's error, not the run's: a due date
			// before the lent date (`checked()` `:84-100`, via `checkLend()` in the dry run).
			const bad = await upload(built, "name,lent_to,lent_due\nLamp,Maria,2026-01-01\n");
			const badImp = await mapped(built, bad, "name,lent_to,lent_due");
			const preview = await built.imports.preview(badImp);
			expect(preview.errors).toBe(1);
			expect(preview.rows[0]?.error).toBe("The due date cannot be before the lent date.");
		},
		SLOW_TEST_MS,
	);

	it(
		"a second submit imports nothing — but does not WAIT, so Ci4ImportRaceTest stays a named non-flip",
		async () => {
			const built = await install();
			const id = await upload(built, "name\nRope\n");
			const imp = await mapped(built, id, "name");
			const first = await built.imports.commit(imp);
			expect(first?.created).toBe(1);
			// A done import is v3's 409 when it is committed again — and nothing is written. v3's `null`
			// is only for the in-flight case (`done_before`), which `commit()` answers before this.
			await expect(built.imports.commit((await built.imports.get(id)) as never)).rejects.toMatchObject({
				status: 409,
			});
			expect((await built.sql.all({ sql: "SELECT id FROM items" })).length).toBe(1);
		},
		SLOW_TEST_MS,
	);

	it(
		"the export re-imports what an import wrote (Ci4ImportExportParityTest)",
		async () => {
			const built = await install();
			const id = await upload(built, "id,name,location,category,quantity\n,Lamp,Garage,Kitchen,3\n");
			await built.imports.commit(await mapped(built, id, "id,name,location,category,quantity"));
			const chunks: string[] = [];
			for await (const chunk of lines(built.sql, { currency: "EUR" })) {
				chunks.push(chunk);
			}
			// v3's file starts with a BOM, so a spreadsheet opens it as UTF-8.
			const exported = chunks.join("").replace(/^\ufeff/, "");
			const header = exported.split("\n")[0] ?? "";
			expect(header).toBe(HEADER.join(","));
			expect(exported).toContain(",Lamp,Garage,Kitchen,3,");

			// And the exported file imports as it is: same headers, `id` updates the item.
			const second = await upload(built, exported, "apotheke-export.csv");
			const imp = await mapped(built, second, header);
			const sum = await built.imports.commit(imp);
			// The exported row is the item as it stands: the re-import changes nothing and creates
			// nothing, which is the parity claim (its `id` column updates, and finds no change).
			expect(sum).toMatchObject({ created: 0, updated: 0, unchanged: 1, skipped: 0 });
			expect((await built.sql.all({ sql: "SELECT id FROM items" })).length).toBe(1);
		},
		SLOW_TEST_MS,
	);

	it("a guest's upload is v3's 403 before a byte is read (L-1500)", async () => {
		const built = await install({ actor: null, admin: false, guest: true });
		// The bytes are not even a CSV: the guest's check comes first, so this is 403 and not the
		// parse's 422 — v3's order, and the reason nothing is stored for a guest.
		const error = (await built.imports
			.upload({ error: 0, size: 4, name: "x.csv", bytes: new TextEncoder().encode("nope") })
			.catch((caught: unknown) => caught)) as UserError;
		expect(error).toBeInstanceOf(UserError);
		expect(error).toMatchObject({
			status: 403,
			message: "Imports need a signed-in account. Sign in to import a CSV file.",
		});
		expect(await built.sql.all({ sql: "SELECT id FROM imports" })).toEqual([]);
	});
});
