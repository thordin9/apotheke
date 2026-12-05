// Citations (D168/D172): the `modules/` paths below are read at `785fc514` — the commit this slice's
// capture was taken at — and they are still present at `5d65939e^`, the commit before the PHP app was
// retired.
//
// `GET|HEAD /media/{full|thumb}/{32hex}.jpg` (plan §5 S2.2a, D402): v3's
// `Apotheke\Media\Controllers\MediaController::serve()` (`:21-64`), the served copy of a photo or its
// thumbnail — never an original.
//
// The whole contract, as v3's own answers define it (`test/fixtures/php-media.json`, captured over
// HTTP with the served file's mtime pinned):
//
//   * **The key** is `ServedImageWriter::key()` (`:102-105`): `KINDS[$kind] . '/' . $name`, and only
//     when the name passes `ImageStore::validName()` (`ImageStore.php:41-44`) — 32 lower-case hex
//     characters and `.jpg`. Anything else is the empty 404, before any store call.
//   * **The order of operations** (`:27-28`): the modification time first, the bytes only when it is
//     not null. A missing object therefore never reads the object; a test asserts `get` was not called.
//   * **The ETag** is `'"' . $name . '-' . $mtime . '"'` (`:34`), the *seconds* the file was last
//     written — `Blobs.head().uploadedAt` (`platform/blobs.ts:22-28`), never the object's opaque etag.
//   * **The header set** is set before the `If-None-Match` test (`:35-38`), so a 304 carries it too. It
//     replaces v4's page cache policy outright: `private, max-age=31536000, immutable`.
//   * **`If-None-Match`** is RFC 9110's weak comparison over a list, `*` included (`:67-84`).
//   * **`Range`** is one byte range (`:93-119`); the branches that answer 200 with the *whole* body are
//     deliberate and are kept — a malformed header, a multi-range list, `last < first` and a bound over
//     15 digits; `first >= length` and a zero suffix answer 416.
//
// What this port does that v3 could not, and why it is not a rewrite:
//
//   * **No `Content-Type` check and no second name test.** The route's own regex is
//     `media/(full|thumb)/([^/]+)` (`routes.generated.ts:33`), so `kind` is one of the two before the
//     handler runs; the only test left is `validName`.
//   * **The whole object is read for a 206.** v3 does the same (`$served->read()` `:28`, `substr` `:59`)
//     because the served copies are small, so `Blobs.get` plus a slice is faithful rather than a
//     shortcut — no R2 range read exists, and none is wanted.
//   * **`Pragma` and `Expires` are sent.** v3's response carries CI4's two defaults on every media
//     answer (`Pragma: no-cache`, `Expires: Thu, 19 Nov 1981 08:52:00 GMT`) because it removes only
//     `Cache-Control` (`:26`) and `Content-Type` (`:30`/`:40`/`:48`). This is the one place v4 can and
//     does match them: this handler owns the whole header set, unlike a page render (D361).
//   * **The 404's cache header is measured, not derived.** v3 answers `Cache-Control: no-store,
//     no-cache, must-revalidate` there — CI4's own error default, which `:26` did not cover — so the
//     capture is the source for it, and this file says so rather than arguing from the code.
//   * **A percent-encoded name is decoded.** v3's CI4 decodes a URI segment before the route matches,
//     so `/media/full/%61<31 hex>.jpg` serves the same bytes as `/media/full/a<31 hex>.jpg`; the capture
//     records it (the `percentEncodedName` case) and this decodes the segment the same way.

import { env } from "cloudflare:workers";
import type { Ctx } from "../http/filters";
import { type BlobHead, type Blobs, INSTALLATION_ID, R2Blobs } from "../platform/blobs";

/** `ServedImageWriter::KINDS` (`:19`): the two served kinds, and the directory each lives in. */
export const KINDS: Readonly<Record<string, string>> = { full: "images", thumb: "thumbs" };

/** `ImageStore::validName()` (`:41-44`): 32 lower-case hex characters and `.jpg`. */
const VALID_NAME = /^[a-f0-9]{32}\.jpg$/;

/** `CI4`'s two response defaults, which v3's media answers carry (`MediaController.php:26,30,40,48`). */
const PRAGMA = "no-cache";
const EXPIRES = "Thu, 19 Nov 1981 08:52:00 GMT";

/** `ServedImageWriter::key()` (`:102-105`): the object key, or null for a name that is not served. */
export const mediaKey = (kind: string, name: string): string | null =>
	KINDS[kind] !== undefined && VALID_NAME.test(name) ? `${KINDS[kind]}/${name}` : null;

/** `MediaController::noneMatch()` (`:67-84`): `*`, or any listed tag equal by the weak comparison. */
export const noneMatch = (header: string, etag: string): boolean => {
	const trimmed = header.trim();
	if (trimmed === "") {
		return false;
	}
	if (trimmed === "*") {
		return true;
	}
	const ours = opaque(etag);
	return trimmed.split(",").some((tag) => opaque(tag.trim()) === ours);
};

/** `MediaController::opaque()` (`:121-129`): the tag without `W/`, or '' when it is not a quoted tag. */
const opaque = (tag: string): string => {
	const strong = tag.startsWith("W/") ? tag.slice(2) : tag;
	return /^"[^"]*"$/.test(strong) ? strong : "";
};

/**
 * `MediaController::range()` (`:93-119`): one byte range of a `length`-byte body — `[first, last]`,
 * `false` when it is not satisfiable (416), or `null` when there is no usable `Range` and the whole
 * body is the answer (200).
 */
export const byteRange = (header: string, length: number): readonly [number, number] | false | null => {
	const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
	if (m === null || (m[1] === "" && m[2] === "")) {
		return null;
	}
	if ((m[1] ?? "").length > 15 || (m[2] ?? "").length > 15) {
		return null;
	}
	if (m[1] === "") {
		const suffix = Number(m[2]);
		if (suffix === 0 || length === 0) {
			return false;
		}
		return [Math.max(0, length - suffix), length - 1];
	}
	const first = Number(m[1]);
	const last = m[2] === "" ? length - 1 : Number(m[2]);
	if (m[2] !== "" && last < first) {
		return null; // invalid: ignored, as RFC 9110 allows
	}
	if (first >= length) {
		return false;
	}
	return [first, Math.min(last, length - 1)];
};

/** The headers every served answer carries, before the conditional and the range are decided. */
const servedHeaders = (etag: string): Record<string, string> => ({
	"Cache-Control": "private, max-age=31536000, immutable",
	ETag: etag,
	"X-Content-Type-Options": "nosniff",
	"Accept-Ranges": "bytes",
	Pragma: PRAGMA,
	Expires: EXPIRES,
});

/** The empty 404, with CI4's error cache header as the capture records it. */
const notFound = (): Response =>
	new Response(null, {
		status: 404,
		headers: {
			"Cache-Control": "no-store, no-cache, must-revalidate",
			Pragma: PRAGMA,
			Expires: EXPIRES,
		},
	});

/**
 * `serve()` `:21-64`, over a store. Exported apart from the router handler so a spec can answer from
 * `MemoryBlobs` and pin `uploadedAt` to the second v3's capture touched.
 */
export const serveMedia = async (ctx: Ctx, blobs: Blobs): Promise<Response> => {
	const m = /^\/media\/([^/]+)\/([^/]+)$/.exec(ctx.path);
	if (m === null) {
		return notFound();
	}
	const kind = m[1] ?? "";
	let name: string;
	try {
		// CI4 decodes a URI segment before the route matches; the capture's `percentEncodedName` case.
		name = decodeURIComponent(m[2] ?? "");
	} catch {
		return notFound();
	}
	const key = mediaKey(kind, name);
	if (key === null) {
		return notFound();
	}
	// The modification time first, then the bytes — and only when the time is not null (`:27-28`).
	const head: BlobHead | null = await blobs.head(key);
	const bytes = head === null ? null : await blobs.get(key);
	if (head === null || bytes === null) {
		return notFound();
	}
	const body = new Uint8Array(bytes);
	const etag = `"${name}-${head.uploadedAt}"`;
	const headers = servedHeaders(etag);
	if (noneMatch(ctx.request.headers.get("if-none-match") ?? "", etag)) {
		// No `Content-Type` on a 304 (`:40`), and no body: the router drops it for HEAD; workerd refuses
		// one here, which is RFC 9110's rule rather than an omission.
		return new Response(null, { status: 304, headers });
	}
	const length = body.byteLength;
	const ifRange = (ctx.request.headers.get("if-range") ?? "").trim();
	const range =
		ifRange === "" || ifRange === etag ? byteRange(ctx.request.headers.get("range") ?? "", length) : null;
	if (range === false) {
		return new Response(null, {
			status: 416,
			headers: { ...headers, "Content-Range": `bytes */${length}` },
		});
	}
	const withType = { ...headers, "Content-Type": "image/jpeg" };
	if (range !== null) {
		const [first, last] = range;
		return new Response(body.slice(first, last + 1), {
			status: 206,
			headers: {
				...withType,
				"Content-Range": `bytes ${first}-${last}/${length}`,
				"Content-Length": String(last - first + 1),
			},
		});
	}
	return new Response(body, { status: 200, headers: { ...withType, "Content-Length": String(length) } });
};

/** The router handler: v3's `MediaController::serve` over the installation's store. */
export const mediaServe = (ctx: Ctx): Promise<Response> => serveMedia(ctx, mediaStore(ctx));

/**
 * The store the two media rows read. `ctx.config.mediaBlobs` is a spec's seam (`RouterConfig`), the
 * same shape `appClock` takes for a pinned date; production leaves it unset and reads the R2 binding.
 */
export const mediaStore = (ctx: Ctx): Blobs =>
	ctx.config.mediaBlobs ?? new R2Blobs(env.BLOBS, INSTALLATION_ID);
