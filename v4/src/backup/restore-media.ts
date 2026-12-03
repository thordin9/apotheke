// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// The media half of `modules/Backup/Restorer.php` (plan §5 Phase 5 S3e, D276): `restorePhotos()` `:1109`,
// `restoreAttachments()` `:1184`, `restoreOriginals()` `:1223`, `linkOriginals()` `:1057`, and the two
// writers they share, `createFrom()` `:914` / `create()` `:940` — with `created` the list v3 walks in
// `discard()` `:968` / `deleteCreated()` `:1007`. What is **not** here is named rather than stubbed:
// `open()`/`inspect()`/`scan()` are `restore-open.ts`, the entries are `zip-read.ts`, the fence is
// `restore-fence.ts`, `originals/index.json` is read through the same `JSON.parse` the rest of v4 uses,
// and the names are `dump.ts`'s `validPhotoName`/`validAttachmentName`/`validOriginalName`.
//
// **Where it runs.** `restoreLocked()` `:403-503` writes photos → attachments → originals **before** the
// rows, inside the fence (`:441-447`), and the camera-original link map **after** the rows, after one
// last fence (`:471-472`). `restore-apply.ts` calls the three functions at the same three points, in
// the same order.
//
// **What D276 changed, and this file does not hide:**
//
//   * **No thumbnail is drawn.** v3 copies `thumbs/<f>` when the archive holds it, and otherwise draws
//     one with `imagecreatefromjpeg()` + `imagejpeg()` (`:1133-1135`, `thumbJpeg()` `:1158-1173`). This
//     build has no image decoder, so an archived thumbnail is copied and a missing one is **not drawn**;
//     `restorePhotos()` counts them and `restore-apply.ts` emits one sentence per restore. A case pins
//     both halves against a v3 archive that has a photo with no thumbnail entry.
//   * **No decode limit applies.** `overDecodeLimits()` `:1152-1155` guarded the redraw; with no redraw
//     there is nothing to guard, and the function is named no-subject instead of ported. Validity is
//     still checked, by the header rather than by `getimagesize()`: the SOI marker `FF D8 FF` and then a
//     SOF marker (whose dimensions v3 read for that limit and this build only needs to see). A file that
//     is not a JPEG is skipped with v3's sentence, word for word; an attachment whose first bytes are
//     not the type its name claims is skipped with v3's other sentence (`Attachments::sniff()`,
//     `modules/Catalog/Items/Attachments.php:59-69`).
//   * **No data directory.** `missingFolders()` `:1024`, `removeEmpty()` `:1033`, `dropParts()` `:957`,
//     the `files/` mkdir with its 0770 mode, the `0640` chmod in `linkOriginals()` and the two `is_link`
//     refusals (`:1071-1078`, `:1271-1275`) have **no v4 subject**: `Blobs` has no folders, no
//     permissions, no temp copies and no links. `missingFolders()`/`removeEmpty()` are named
//     no-subject rather than emulated.
//   * **Writes are put-if-absent.** v3 checks `exists()` and keeps what is there; v4 has
//     `Blobs.putIf(key, bytes, null)`, which is the same rule and is atomic, so the check and the write
//     cannot be told apart by a concurrent writer. Only an object **this call** created is noted, so a
//     failed restore deletes no object it found. v3 noted the name *before* the local write so a fatal
//     error right afterwards still removed it; here the note follows the resolved `putIf` — the only
//     order in which "kept" and "created" are distinguishable. The window is one microtask and a
//     terminate inside it leaves an object that `discard()` cannot know about; named, not hidden.
//
// **Memory.** v3 spooled every entry to a temp file and streamed it into `Storage`. There is no disk
// here, so one media object is held whole — bounded by `MAX_ENTRY` (200 MiB, `zip-read.ts`) and, in
// practice, by the largest upload the app accepts. `backup.json` keeps its streaming reader; only the
// files it names are read whole, one at a time.

import { type Blobs, prefixed } from "../platform/blobs";
import { LeaseDenied } from "../platform/lease";
import { validOriginalName, validPhotoName } from "./dump";
import { FAILED, type ZipIndexEntry, type ZipReader } from "./zip-read";

/** `Restorer`'s sentence for an attachment whose bytes are not its extension (`:1199`). */
export const ATTACHMENT_MISMATCH = (name: string): string =>
	`Attachment ${name} does not match its type and was skipped.`;

/** `Restorer`'s sentence for a photo that is not a JPEG (`:1123`). */
export const NOT_A_JPEG = (name: string): string => `Photo ${name} is not a JPEG and was skipped.`;

/** `Restorer`'s sentence for a camera file `originals/index.json` names and the archive lacks (`:1263`). */
export const ORIGINAL_MISSING = (base: string): string => `Original ${base} is missing from the archive.`;

/** `Restorer`'s sentence for an `originals/index.json` that will not parse (`:1249`). */
export const INDEX_SKIPPED = "originals/index.json was skipped.";

/** `Restorer`'s two sentences for a camera file that cannot be written (`:1274`, `:1124`-style warning). */
export const CAMERA_FILES_FAILED =
	"Camera files could not be restored (originals directory is not writable).";

/**
 * D276's one sentence per restore, when the archive had no thumbnail for a photo that was restored:
 * this build has no image decoder, so the thumbnail is absent rather than drawn.
 */
export const thumbsNotDrawn = (count: number): string =>
	`${count} ${count === 1 ? "thumbnail was" : "thumbnails were"} not drawn: this build has no image decoder.`;

/** An object this restore wrote, so a failure can remove it (`Restorer`'s `$created`). */
export interface CreatedMedia {
	readonly store: Blobs;
	readonly key: string;
}

/** The two stores the media half writes: the data bucket (`images/`, `thumbs/`, `files/`) and the originals. */
export interface MediaStores {
	/** `$this->data`: `images/`, `thumbs/`, `files/`. */
	readonly data: Blobs;
	/** `$this->originals`: `originals/` — a bare key is a camera file, `map/<32>` a link. Null: derive from `data`. */
	readonly originals?: Blobs | null;
	/**
	 * `$this->fence()`: v3's per-file checkpoint, which throws when another restore owns the fence. Absent:
	 * no check — v3's local path had none (`$this->fences` was empty without an object lease); kept
	 * optional so a caller that holds a lease can pass it and one that does not is not silently checked.
	 */
	readonly fence?: () => Promise<void>;
}

/** `originals/` as a prefix of the one bucket (`create.ts`'s `ORIGINALS_PREFIX`). */
const ORIGINALS = "originals/";

const originalsOf = (media: MediaStores): Blobs => media.originals ?? prefixed(media.data, ORIGINALS);

/** A media entry's bytes, or null when the archive does not carry it. `extract()`: size and crc checked. */
const extract = async (zip: ZipReader, name: string): Promise<Uint8Array | null> => {
	const entry: ZipIndexEntry | undefined = zip.entry(name);
	if (entry === undefined) {
		return null;
	}
	const parts: Uint8Array[] = [];
	let size = 0;
	for await (const slice of zip.entryBytes(entry)) {
		parts.push(slice);
		size += slice.length;
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
};

/** The SOF markers a JPEG may carry; `getimagesize()` accepts all of them. */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/**
 * `@getimagesize($file) !== false && $info[2] === IMAGETYPE_JPEG`, by the header: the SOI marker and
 * then a frame header. A truncated file with no SOF is not a JPEG, as `getimagesize()` answers.
 */
export const jpegSize = (bytes: Uint8Array): { readonly width: number; readonly height: number } | null => {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
		return null;
	}
	let at = 2;
	while (at + 4 <= bytes.length) {
		if (bytes[at] !== 0xff) {
			return null;
		}
		const marker = bytes[at + 1] ?? 0;
		if (marker === 0xff) {
			at += 1;
			continue;
		}
		// Stand-alone markers carry no length.
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			at += 2;
			continue;
		}
		// End of image, or the start of the scan: no frame header was found before the pixels.
		if (marker === 0xd9 || marker === 0xda) {
			return null;
		}
		const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
		if (length < 2) {
			return null;
		}
		if (SOF.has(marker)) {
			if (at + 9 > bytes.length) {
				return null;
			}
			const height = ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0);
			const width = ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0);
			return width === 0 || height === 0 ? null : { width, height };
		}
		at += 2 + length;
	}
	return null;
};

/** `Attachments::sniff()`: the type by its first bytes, or null. */
export const sniff = (head: Uint8Array): string | null => {
	const starts = (signature: readonly number[], from = 0): boolean =>
		head.length >= from + signature.length && signature.every((b, i) => head[from + i] === b);
	if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) {
		return "pdf"; // %PDF-
	}
	if (starts([0xff, 0xd8, 0xff])) {
		return "jpg";
	}
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return "png";
	}
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
		return "webp"; // RIFF….WEBP
	}
	return null;
};

/** The extension `pathinfo($f, PATHINFO_EXTENSION)` answers, lowercased as `Attachments::sniff()` is. */
const extensionOf = (name: string): string => {
	const at = name.lastIndexOf(".");
	return at === -1 ? "" : name.slice(at + 1).toLowerCase();
};

/**
 * `create()`/`createFrom()` as one write-absent: an object that is already there is kept, and only one
 * this call created is noted (v3's `RestoreMutation::createIfAbsent()` branch on the object store).
 */
const putAbsent = async (
	store: Blobs,
	key: string,
	bytes: Uint8Array,
	created: CreatedMedia[],
): Promise<void> => {
	if (await store.putIf(key, bytes, null)) {
		created.push({ store, key });
	}
};

/** `createFrom()`'s refusal when the object store cannot take the bytes: v3's `FAILED`. */
const failed = (cause: unknown): never => {
	if (cause instanceof LeaseDenied) {
		throw cause;
	}
	throw new Error(FAILED);
};

/**
 * `Restorer::restorePhotos()` `:1109`: each served photo must be a JPEG and is written when it is not
 * already there, and its archived thumbnail is copied when the archive holds one. A thumbnail the
 * archive does not hold is **not drawn** (D276) and counted, so `restore-apply.ts` can say so once.
 *
 * `photos` is v3's count: one per photo that passed the JPEG check, whether or not the object already
 * existed (`:1142` increments before the write).
 */
export const restorePhotos = async (
	zip: ZipReader,
	files: readonly string[],
	media: MediaStores,
	warnings: string[],
	created: CreatedMedia[],
): Promise<{ readonly written: number; readonly notDrawn: number }> => {
	let written = 0;
	let notDrawn = 0;
	for (const file of files) {
		await media.fence?.();
		const photo = await extract(zip, `images/${file}`);
		if (photo === null) {
			continue;
		}
		if (jpegSize(photo) === null) {
			warnings.push(NOT_A_JPEG(file));
			continue;
		}
		if ((await media.data.head(`images/${file}`)) === null) {
			await putAbsent(media.data, `images/${file}`, photo, created).catch(failed);
		}
		if ((await media.data.head(`thumbs/${file}`)) === null) {
			const thumb = await extract(zip, `thumbs/${file}`);
			if (thumb !== null && jpegSize(thumb) !== null) {
				await putAbsent(media.data, `thumbs/${file}`, thumb, created).catch(failed);
			} else {
				notDrawn += 1;
			}
		}
		written += 1;
	}
	return { written, notDrawn };
};

/**
 * `Restorer::restoreAttachments()` `:1184`: an attachment whose first bytes are the type its name says
 * is written when it is not already there; one that already exists is kept **before** the type check,
 * as v3's `continue` does. `files/`' mkdir has no v4 subject (a key prefix needs no folder).
 */
export const restoreAttachments = async (
	zip: ZipReader,
	files: readonly string[],
	media: MediaStores,
	warnings: string[],
	created: CreatedMedia[],
): Promise<void> => {
	for (const file of files) {
		await media.fence?.();
		const bytes = await extract(zip, `files/${file}`);
		if (bytes === null) {
			continue;
		}
		if ((await media.data.head(`files/${file}`)) !== null) {
			continue;
		}
		if (sniff(bytes.subarray(0, 16)) !== extensionOf(file)) {
			warnings.push(ATTACHMENT_MISMATCH(file));
			continue;
		}
		await putAbsent(media.data, `files/${file}`, bytes, created).catch(failed);
	}
};

/**
 * `Restorer::restoreOriginals()` `:1223`: the camera files the archive keeps, next to the photos they
 * belong to, and the `map/<first 32 of the served name>` entry that points at them — collected in
 * `links` because v3 writes the map only **after** the rows commit (`:471-472`).
 *
 * `originals/index.json` is v3's contract: a JSON object of served name → kept name; the **last** value
 * of a key counts (`json_decode()`'s rule, which `JsonReader` reproduced); a served name must be a
 * valid photo name and be in `photoFiles`; a kept name must be `validOriginalName()`; a pair that fails
 * is dropped; an index that will not parse is one warning and nothing used. v3 streamed the file with
 * `JsonReader`; here it is parsed whole (bounded by `MAX_ENTRY`), which is the only reader v4 has.
 */
export const restoreOriginals = async (
	zip: ZipReader,
	photoFiles: readonly string[],
	media: MediaStores,
	warnings: string[],
	created: CreatedMedia[],
	links: Map<string, string>,
): Promise<void> => {
	const raw = await extract(zip, "originals/index.json");
	if (raw === null || raw.length === 0) {
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		warnings.push(INDEX_SKIPPED);
		return;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		// v3's `JsonReader` accepts `{`/`[`; an array's keys are integers, which fail `is_string()`.
		return;
	}
	const photos = new Set(photoFiles);
	const pairs = new Map<string, string>();
	for (const [served, base] of Object.entries(parsed as Record<string, unknown>)) {
		if (validPhotoName(served) && photos.has(served) && validOriginalName(base)) {
			pairs.set(served, base as string);
		} else {
			pairs.delete(served); // the last value of a key counts, as `json_decode()` keeps it
		}
	}
	const originals = originalsOf(media);
	for (const [served, base] of pairs) {
		const bytes = await extract(zip, `originals/${base}`);
		if (bytes === null) {
			warnings.push(ORIGINAL_MISSING(base));
			continue;
		}
		try {
			if ((await originals.head(base)) === null) {
				await putAbsent(originals, base, bytes, created);
			}
			links.set(`map/${served.slice(0, 32)}`, base);
		} catch (error) {
			if (error instanceof LeaseDenied) {
				throw error;
			}
			warnings.push(CAMERA_FILES_FAILED);
			return;
		}
	}
};

/**
 * `Restorer::linkOriginals()` `:1057`, after the rows: each map entry is written **over** whatever is
 * there (a restore replaces the pointer, `:1086-1089` — not a put-if-absent). A write that fails stops
 * the map with v3's warning; a lost fence propagates.
 */
export const linkOriginals = async (
	links: ReadonlyMap<string, string>,
	media: MediaStores,
	warnings: string[],
): Promise<void> => {
	const originals = originalsOf(media);
	for (const [key, base] of links) {
		await media.fence?.();
		try {
			await originals.put(key, base);
		} catch (error) {
			if (error instanceof LeaseDenied) {
				throw error;
			}
			warnings.push(CAMERA_FILES_FAILED);
			return;
		}
	}
};

/**
 * `Restorer::discard()` `:968` / `deleteCreated()` `:1007`: remove what this restore wrote, newest
 * first, **only while the fence is still ours** — v3's rule, because a newer restore may own those
 * names by now. A lost fence leaves the objects rather than deleting another restore's files.
 */
export const discard = async (
	created: readonly CreatedMedia[],
	fence?: () => Promise<void>,
): Promise<void> => {
	if (created.length === 0) {
		return;
	}
	if (fence !== undefined) {
		try {
			await fence();
		} catch {
			return;
		}
	}
	for (const { store, key } of [...created].reverse()) {
		try {
			await store.delete(key);
		} catch {
			// Best effort: the name is random and no row refers to it.
		}
	}
};
