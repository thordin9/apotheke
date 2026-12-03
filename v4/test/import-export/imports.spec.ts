// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The CSV import store (plan §5 Phase 5 S5b, D255): `src/import-export/imports.ts` against v3's own
// cases — `tests/Modules/ImportExport/ImportsTest.php` (6 methods) for what this slice can carry, and
// `ImportPreviewTest.php`'s dry-run subject in `preview.spec.ts` beside this file.
//
// **One case per carried method, named after it.** The methods v3's file names and this one does not:
// `run`, `commitRows`, `commit`, `commitHosted`, `errorLine`, `hostedLine`, `summary`, `rowErrors`,
// `summaryText` and `hold()` are S5c's (they write), and `ImportsTest`'s four run cases stay scheduled
// for exactly that reason — not a decision taken, pending work.
//
// The catalogue is the seeded one (`test/helpers/imports.ts`), because the fixture was captured on a
// seeded install and the dry run's `made` lists are a function of what exists.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import {
	autoMap,
	blank,
	checkLend,
	columns,
	GUEST_UPLOAD,
	Imports,
	key,
	MAX_BYTES,
	mapping,
	tags,
	unique,
} from "../../src/import-export/imports";
import { R2Blobs } from "../../src/platform/blobs";
import { CSV, seedCatalogue } from "../helpers/imports";

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5b-imports-${n}`)) as unknown as InstallationStub,
	);
};

const NOW = new Date("2026-01-02T10:00:00Z");

interface Over {
	readonly actor?: string | null;
	readonly admin?: boolean;
	readonly guest?: boolean;
	readonly createMissing?: boolean;
	readonly now?: Date;
}

const store = (sql: Sql, blobs: R2Blobs, over: Over = {}): Imports =>
	new Imports({
		sql,
		blobs,
		now: over.now ?? NOW,
		zone: "UTC",
		createMissing: over.createMissing ?? true,
		actor: over.actor === undefined ? "ed" : over.actor,
		admin: over.admin ?? false,
		guest: over.guest ?? false,
	});

/** `assertRefused()`: the status and, where v3 names one, the sentence. */
const refused = async (call: () => Promise<unknown>, status: number, message?: string): Promise<void> => {
	try {
		await call();
	} catch (error) {
		expect(error).toBeInstanceOf(UserError);
		expect((error as UserError).status).toBe(status);
		if (message !== undefined) {
			expect((error as UserError).message).toBe(message);
		}
		return;
	}
	throw new Error(`expected a ${status} refusal`);
};

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A row this test wrote, which cannot be null: an assertion, not a cast. */
const must = <T>(value: T | null): T => {
	if (value === null) {
		throw new Error("expected a row");
	}
	return value;
};

const file = (text: string, name = "import.csv", over: { error?: number; size?: number } = {}) => ({
	error: over.error ?? 0,
	size: over.size ?? bytes(text).length,
	name,
	bytes: bytes(text),
});

const count = async (sql: Sql, table: string): Promise<number> =>
	Number((await sql.all(statement(`SELECT COUNT(*) AS n FROM ${table}`)))[0]?.n ?? 0);

let sql: Sql;
let blobs: R2Blobs;

beforeEach(async () => {
	sql = fresh();
	await runMigrations(sql);
	blobs = new R2Blobs(env.BLOBS, `default-s5b-${n}`);
});

describe("Imports::upload", () => {
	it("refuses a guest before anything is read, stored or inserted (L-1500)", async () => {
		await seedCatalogue(sql);
		await refused(() => store(sql, blobs, { guest: true }).upload(file(CSV)), 403, GUEST_UPLOAD);
		expect(await count(sql, "imports")).toBe(0);
		expect(await blobs.list("tmp/")).toEqual([]);
	});

	it("refuses no file, and a transfer that failed, with one sentence", async () => {
		await seedCatalogue(sql);
		await refused(() => store(sql, blobs).upload(null), 422, "Choose a CSV file to import.");
		// `UPLOAD_ERR_INI_SIZE` is 1: a file the server refused to take is "no file" to v3.
		await refused(
			() => store(sql, blobs).upload(file(CSV, "x.csv", { error: 1 })),
			422,
			"Choose a CSV file to import.",
		);
		expect(await count(sql, "imports")).toBe(0);
	});

	it("refuses a file larger than 5 MB before reading its bytes", async () => {
		await seedCatalogue(sql);
		await refused(
			() => store(sql, blobs).upload({ error: 0, size: MAX_BYTES + 1, name: "big.csv", bytes: bytes("x") }),
			422,
			"That file is larger than 5 MB.",
		);
	});

	it("refuses a NUL in the first 4,096 bytes as not a CSV", async () => {
		await seedCatalogue(sql);
		const nul = `a,b\n1,2${String.fromCharCode(0)}\n`;
		await refused(() => store(sql, blobs).upload(file(nul)), 422, "That does not look like a CSV file.");
		expect(await count(sql, "imports")).toBe(0);
	});

	it("parses before it inserts: a file that is not a CSV leaves no row and writes nothing", async () => {
		await seedCatalogue(sql);
		await refused(() => store(sql, blobs).upload(file("only a header\n")), 422);
		expect(await count(sql, "imports")).toBe(0);
		expect(await blobs.list("tmp/")).toEqual([]);
	});

	it("registers the import before it stores the file, and answers what was written", async () => {
		await seedCatalogue(sql);
		const imports = store(sql, blobs);
		const id = await imports.upload(file(CSV, "upload.csv"));
		expect(id).toBe(1);
		const imp = await imports.get(id);
		expect(imp).not.toBeNull();
		expect(imp?.file_name).toBe("upload.csv");
		expect(imp?.status).toBe("uploaded");
		expect(imp?.total_rows).toBe(6);
		expect(imp?.actor).toBe("ed");
		// The mapping is `autoMap()`'s, and the options are the setting plus "do not skip errors".
		expect(imp?.mapping).toEqual([
			"id",
			"name",
			"location",
			"category",
			"quantity",
			"notes",
			"tags",
			"value",
			"purchase_date",
			"serial",
			"barcode",
			"min_qty",
			"expires_on",
			"lent_to",
			"lent_due",
		]);
		expect(imp?.options).toEqual({ create: true, skip_errors: false });
		// The file is under v3's own key, and it is the bytes that arrived.
		expect(new TextDecoder().decode((await blobs.get(key(id))) ?? new ArrayBuffer(0))).toBe(CSV);
		// `import_create_missing` is what the row's `create` starts as.
		const off = await store(sql, blobs, { createMissing: false }).upload(file(CSV, "second.csv"));
		expect((await imports.get(off))?.options.create).toBe(false);
	});

	it("keeps v3's file-name rule: cleaned to 120, and 'import.csv' when nothing is left", async () => {
		await seedCatalogue(sql);
		const imports = store(sql, blobs);
		expect((await imports.get(await imports.upload(file(CSV, "  my  file.csv "))))?.file_name).toBe(
			"my file.csv",
		);
		expect((await imports.get(await imports.upload(file(CSV, "   "))))?.file_name).toBe("import.csv");
	});
});

describe("Imports::sweep", () => {
	const insert = (id: number, status: string, createdAt: string) =>
		statement(
			`INSERT INTO imports (id, file_name, status, total_rows, mapping, options, created_at, actor)
			 VALUES (?,?,'${status}',0,'[]','{}',?,'ed')`,
			[id, "swept.csv", createdAt],
		);

	it("deletes only an uploaded import's file after a day, and leaves every row", async () => {
		await seedCatalogue(sql);
		await sql.batch([
			insert(1, "uploaded", "2026-01-01 10:00:01"), // 23 h 59 m 59 s old: kept
			insert(2, "uploaded", "2026-01-01 09:59:59"), // a day and a second: swept
			insert(3, "done", "2026-01-01 09:00:00"), // finished: its file is not the sweeper's
		]);
		for (const id of [1, 2, 3]) {
			await blobs.put(key(id), "csv");
		}
		const swept = await store(sql, blobs).sweep();
		expect(swept).toEqual([2]);
		expect(await blobs.get(key(1))).not.toBeNull();
		expect(await blobs.get(key(2))).toBeNull();
		expect(await blobs.get(key(3))).not.toBeNull();
		expect(await count(sql, "imports")).toBe(3);
	});

	it("does not report an id whose file is already gone", async () => {
		await seedCatalogue(sql);
		await sql.batch([insert(1, "uploaded", "2026-01-01 09:00:00")]);
		expect(await store(sql, blobs).sweep()).toEqual([]);
	});
});

describe("Imports::get and recent", () => {
	it("answers null for a missing id and decodes the three JSON columns", async () => {
		await seedCatalogue(sql);
		const imports = store(sql, blobs);
		expect(await imports.get(99)).toBeNull();
		await imports.upload(file(CSV));
		await sql.batch([
			statement("UPDATE imports SET result = ? WHERE id = 1", [JSON.stringify({ created: 2, made: {} })]),
			statement("UPDATE imports SET finished_at = '2026-01-02 10:00:30' WHERE id = 1"),
		]);
		const imp = await imports.get(1);
		expect(imp?.result).toEqual({ created: 2, made: {} });
		expect(imp?.finished_at).toBe("2026-01-02 10:00:30");
	});

	it("shows an admin every upload and an editor only its own (N-1441)", async () => {
		await seedCatalogue(sql);
		await store(sql, blobs, { actor: "ed" }).upload(file(CSV, "mine.csv"));
		await store(sql, blobs, { actor: "eli" }).upload(file(CSV, "theirs.csv"));
		const mine = await store(sql, blobs, { actor: "ed" }).recent();
		expect(mine.map((row) => row.file_name)).toEqual(["mine.csv"]);
		const all = await store(sql, blobs, { actor: "ed", admin: true }).recent();
		expect(all.map((row) => row.file_name)).toEqual(["theirs.csv", "mine.csv"]);
		// A guest has no uploads: no account, no rows (not "everything").
		expect(await store(sql, blobs, { actor: null }).recent()).toEqual([]);
	});
});

describe("Imports::rows", () => {
	it("answers 410 'upload it again' when the stored file is gone", async () => {
		await seedCatalogue(sql);
		const imports = store(sql, blobs);
		const id = await imports.upload(file(CSV));
		const imp = must(await imports.get(id));
		await blobs.delete(key(id));
		await refused(() => imports.rows(imp), 410, "The uploaded file is gone – upload it again.");
	});

	it("parses the stored bytes back into the header and the six rows", async () => {
		await seedCatalogue(sql);
		const imports = store(sql, blobs);
		const imp = must(await imports.get(await imports.upload(file(CSV))));
		const parsed = await imports.rows(imp);
		expect(parsed.header[1]).toBe("name");
		expect(parsed.rows).toHaveLength(6);
		expect(parsed.rows[0]?.[1]).toBe("Lamp");
	});
});

describe("Imports::autoMap", () => {
	it("maps a folded header name to the first field that claims it", () => {
		expect(autoMap(["Name", "QUANTITY", "Location", "tags", "nonsense"])).toEqual([
			"name",
			"quantity",
			"location",
			"tags",
			"",
		]);
		// `item` is `name`'s alias, but `name` already took the field: a second column stays unmapped.
		expect(autoMap(["name", "item"])).toEqual(["name", ""]);
		// The Greek aliases are stored folded, so the folded header matches them.
		expect(autoMap(["Όνομα", "Θέση", "Κατηγορία", "Ποσότητα"])).toEqual([
			"name",
			"location",
			"category",
			"quantity",
		]);
		// A header cell is cleaned to 80 and trimmed before folding.
		expect(autoMap(["  Item  "])).toEqual(["name"]);
	});
});

describe("Imports::mapping", () => {
	it("refuses a field chosen for two columns, naming its label", async () => {
		await refused(
			() => Promise.resolve(mapping(["a", "b"], { col: ["name", "name"] })),
			422,
			"“Name” is chosen for two columns.",
		);
	});

	it("refuses a mapping with no name column", async () => {
		await refused(
			() => Promise.resolve(mapping(["a", "b"], { col: ["location", "quantity"] })),
			422,
			"Choose which column holds the item name.",
		);
	});

	it("ignores a column that is not a field, and keeps the empty slot", () => {
		const [map] = mapping(["a", "b", "c"], { col: ["name", "nonsense", ""] });
		expect(map).toEqual(["name", "", ""]);
	});

	it("reads a string `col` as its characters, which never map to a field", async () => {
		// v3's legacy `(string)($post['col'][$i] ?? '')`: a string indexes its own characters.
		await refused(
			() => Promise.resolve(mapping(["a", "b", "c"], { col: "name" })),
			422,
			"Choose which column holds the item name.",
		);
	});

	it("reads the two options with PHP's truthiness", () => {
		expect(mapping(["a"], { col: ["name"], create: "0", skip_errors: "1" })[1]).toEqual({
			create: false,
			skip_errors: true,
		});
		expect(mapping(["a"], { col: ["name"], create: "", skip_errors: [] })[1]).toEqual({
			create: false,
			skip_errors: false,
		});
		expect(mapping(["a"], { col: ["name"], create: true, skip_errors: undefined })[1]).toEqual({
			create: true,
			skip_errors: false,
		});
	});
});

describe("Imports' pure helpers", () => {
	it("columns() turns a mapping into field => index, ignoring the empty slots", () => {
		expect(columns(["id", "", "name"])).toEqual({ id: 0, name: 2 });
	});

	it("blank() is v3's empty run, in its key order", () => {
		expect(Object.keys(blank())).toEqual([
			"rows",
			"created",
			"updated",
			"unchanged",
			"errors",
			"skipped",
			"made",
			"committed",
			"done_before",
		]);
	});

	it("unique() dedupes each made-list and keeps the first spelling", () => {
		expect(unique({ location: ["Shed", "Shed"], category: ["a", "b", "a"], tag: [] })).toEqual({
			location: ["Shed"],
			category: ["a", "b"],
			tag: [],
		});
	});

	it("checkLend() refuses an empty borrower and a due date before today", async () => {
		await refused(
			() => Promise.resolve(checkLend("   ", null, "2026-01-02")),
			422,
			"Enter who you lent it to.",
		);
		// A control character that is not whitespace does not count as text.
		await refused(
			() => Promise.resolve(checkLend("\u0001\u0002", null, "2026-01-02")),
			422,
			"Enter who you lent it to.",
		);
		await refused(
			() => Promise.resolve(checkLend("Dana", "2026-01-01", "2026-01-02")),
			422,
			"The due date cannot be before the lent date.",
		);
		// Today is not before today.
		expect(() => checkLend("Dana", "2026-01-02", "2026-01-02")).not.toThrow();
	});

	it("tags() splits on commas, semicolons and newlines, drops '#', and dedupes by fold", async () => {
		expect(tags("Tea, tea; #Coffee\n\nOutdoor")).toEqual(["Tea", "Coffee", "Outdoor"]);
		// 40 characters a part, after the spaces are collapsed.
		expect(tags(`${"x".repeat(45)}`)[0]).toHaveLength(40);
		await refused(
			() => Promise.resolve(tags([...Array(21).keys()].map((i) => `t${i}`).join(","))),
			422,
			"An item can have at most 20 tags.",
		);
		expect(tags([...Array(20).keys()].map((i) => `t${i}`).join(","))).toHaveLength(20);
	});
});
