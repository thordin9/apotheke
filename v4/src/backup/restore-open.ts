// `Restorer::open()` — the dry run `POST /api/v1/restores/{id}/finish` answers (plan §5 Phase 5 S3b,
// D223).
//
// v3's `inspect()` opens the archive, checks the directory (`checkEntries()`), copies `backup.json`
// out to a temp file, checks it with `scan()`, then counts the photos the archive carries and warns
// about the ones `backup.json` names and the zip does not hold. This is that, minus the restore: the
// same three sentences for the archive, the same scan (`json-scan.ts`), the same warnings, in the same
// order (`photoFiles` and `attachmentFiles` sorted byte-wise, photos before attachments).
//
// **The one cost v4 pays and v3 did not.** v3 copied `backup.json` to a file and then read the file
// twice — once to check it, once to scan it — and a damaged entry was caught by the copy. There is no
// temp file here, so the entry is read from the upload twice: once drained and crc32-checked, then
// scanned. The second read re-fetches only the chunks the entry occupies, which is its own front
// region of the archive, and it buys v3's ordering: a damaged `backup.json` is reported as damaged
// even when its bytes also fail to parse.
//
// A damaged `backup.json` is `'This is not an Apotheke backup (backup.json is missing).'` — not
// `FAILED` — because that is the sentence v3 passed to `extract()` for this entry, and a client
// matches on it.

import { UserError } from "../auth/users";
import { TABLES } from "./dump";
import { scanBackupJson } from "./json-scan";
import { ZipReader, type ZipSource } from "./zip-read";

/** What the dry run answers: `Opened`, without the zip handle. */
export interface Opened {
	/** Row counts, in the document's order. */
	readonly tables: Readonly<Record<string, number>>;
	readonly photos: number;
	readonly created_at: string;
	readonly driver: string;
	readonly warnings: readonly string[];
	/** Each table's columns (`scan()`'s `columns`), which the restore stages by (S3d). */
	readonly columns: ReadonlyMap<string, readonly string[]>;
	/** Whether the archive carries a `settings` object (`is_array($b['settings'])`). */
	readonly hasSettings: boolean;
	/**
	 * `$b['settings']` as the document carries it — the map `import()` takes (S3f), or a list, which
	 * `import()` reads as the keys `"0"`, `"1"`, … and ignores, as PHP's `is_array()` does. Null when
	 * the archive has none, or has one of another JSON type, which `is_array()` also refuses.
	 */
	readonly settings: unknown;
	/**
	 * The served photos the rows name, sorted byte-wise (`Restorer::inspect()`'s `photoFiles`): S3e's
	 * restore writes each one, and `originals/index.json` is checked against the same list.
	 */
	readonly photoFiles: readonly string[];
	/** The attachments the rows name, sorted byte-wise (`$b['attachmentFiles']`). */
	readonly attachmentFiles: readonly string[];
}

/** `extract()`'s damage sentence for this entry, which is v3's. */
const NO_BACKUP_JSON = "This is not an Apotheke backup (backup.json is missing).";

export interface OpenDependencies {
	/** The migration versions this install has. */
	readonly known: readonly string[];
	/** `Backups::columns($t)`. */
	readonly columns: (table: string) => Promise<readonly string[]>;
}

/** `Restorer::open()`: the archive checked, `backup.json` scanned, the photos counted. */
export const openBackup = async (source: ZipSource, deps: OpenDependencies): Promise<Opened> =>
	await openArchive(await ZipReader.open(source), deps);

/**
 * The same over an archive already opened: the restore reads `backup.json` a second time for its rows
 * (S3d), and opening the archive twice would decode the same directory twice for nothing.
 */
export const openArchive = async (zip: ZipReader, deps: OpenDependencies): Promise<Opened> => {
	const entry = zip.entry("backup.json");
	if (entry === undefined) {
		// `ZipReader.open()` already refused an archive without it; this is the type narrowing.
		throw new UserError(NO_BACKUP_JSON, 422);
	}
	try {
		for await (const _slice of zip.entryBytes(entry)) {
			// The drain: `extract()`'s size and crc32 check, and nothing else.
		}
	} catch (error) {
		// `extract()`'s one sentence for a `backup.json` that will not read: v3 passed this string as
		// the damaged-entry message, so a short entry, a bad crc32 and a deflate that will not decode
		// all answer it rather than `FAILED`.
		if (error instanceof UserError) {
			throw new UserError(NO_BACKUP_JSON, 422);
		}
		throw error;
	}
	const scan = await scanBackupJson(zip.entryBytes(entry), {
		known: deps.known,
		tables: TABLES,
		columns: deps.columns,
	});
	let photos = 0;
	const warnings: string[] = [];
	for (const file of scan.photoFiles) {
		if (!zip.has(`images/${file}`)) {
			warnings.push(`Photo ${file} is missing from the archive.`);
			continue;
		}
		photos += 1;
	}
	for (const file of scan.attachmentFiles) {
		if (!zip.has(`files/${file}`)) {
			warnings.push(`Attachment ${file} is missing from the archive.`);
		}
	}
	const tables: Record<string, number> = {};
	for (const [table, rows] of scan.counts) {
		tables[table] = rows;
	}
	return {
		tables,
		photos,
		created_at: scan.created_at,
		driver: scan.driver,
		warnings,
		columns: scan.columns,
		hasSettings: scan.hasSettings,
		settings: scan.settings,
		photoFiles: scan.photoFiles,
		attachmentFiles: scan.attachmentFiles,
	};
};
