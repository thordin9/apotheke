// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `GET /export.csv` and `HEAD /export.csv` (plan §5 Phase 5 S5a, D248): v3's
// `modules/ImportExport/Controllers/ImportController::export()` `:94-106`, and the two route rows that
// name it — `routes.generated.ts:81` (GET) and `:157` (HEAD), both `permission: export`. Until this
// landing both fell through to `notPorted` (501); they now answer v3's own headers and body.
//
// v3's answer, header for header (`ImportController.php:99-106`):
//
//   200 · Content-Type: text/csv; charset=utf-8
//       · Cache-Control: no-store, no-cache, must-revalidate   (SESSION_CACHE, `:26`)
//       · Content-Disposition: attachment; filename="apotheke-<today>.csv"
//
// The four security headers are not set here: `securityheaders` is an after-filter and adds the page
// set to every non-problem answer (`src/http/filters.ts:683-703`), which is where v3's
// `SecurityHeaders` filter puts them too — the capture in `php-export.json` pins the result.
//
// `today` is `Calendar::today()` (`modules/Catalog/Calendar.php:42-45`): the clock's instant in the
// `timezone` setting's zone, `Y-m-d`. The `timezone` and `currency` settings are read in one query and
// fall back to the config defaults (`db/settings-schema.ts`'s `cfg:` entries) only when a row is
// missing — an install is seeded with every key, so the fallback is for a database migrated but never
// seeded.
//
// **A read that fails after the first byte ends the stream, as v3's does.** The status and headers are
// sent before any row, so a page after the first that cannot be read leaves a truncated download rather
// than a 500 — that is `StreamedResponse`'s behaviour too, and the reason the *first* page is read
// before the response exists.
//
// **Two deltas, named.** HEAD is answered from this handler by the router's `headasget` rule (the
// body is dropped after the handler returns, `src/http/router.ts:259-263`), so a HEAD costs the first
// page's read and nothing after it — the stream is never pulled again. And `StreamedResponse::from()`
// (`modules/Core/Http/StreamedResponse.php`, 76 lines) has no v4 countertype: the body is a
// `ReadableStream` built here, which is the same property (chunks as they are produced, no whole file
// in memory) without PHP's flush behaviour, because workerd does the flushing.

import { decodeSetting } from "../db/settings-schema";
import { type Sql, statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { clockFrom } from "../platform/clock";
import { CONFIG_DEFAULTS } from "../platform/config";
import { lines } from "./export";

/** `SESSION_CACHE` (`ImportController.php:26`): the header v3 puts on every page-ish answer. */
const SESSION_CACHE = "no-store, no-cache, must-revalidate";

/** One settings read, decoded: the two rows this route needs, each falling back to its `cfg:` default. */
const settingsFor = async (sql: Sql): Promise<{ currency: string; timezone: string }> => {
	const rows = await sql.all(
		statement("SELECT name, value FROM settings WHERE name IN ('currency', 'timezone')"),
	);
	let currency: string = CONFIG_DEFAULTS.currency;
	let timezone: string = CONFIG_DEFAULTS.timezone;
	for (const row of rows) {
		const value = decodeSetting(typeof row.value === "string" ? row.value : null);
		if (typeof value !== "string") continue;
		if (row.name === "currency" && value !== "") currency = value;
		if (row.name === "timezone" && value !== "") timezone = value;
	}
	return { currency, timezone };
};

/**
 * `Calendar::today()`: `Y-m-d` at the clock's instant in the app's zone. A zone the runtime does not
 * know is not a refusal — PHP's `Calendar::zone()` catches the exception and keeps the default — so the
 * fallback is UTC, which is the zone a fresh install seeds.
 */
const todayIn = (zone: string, now: Date): string => {
	try {
		const parts = new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).formatToParts(now);
		const at = (kind: string): string => parts.find((part) => part.type === kind)?.value ?? "";
		return `${at("year")}-${at("month")}-${at("day")}`;
	} catch {
		return now.toISOString().slice(0, 10);
	}
};

/** `ImportController::export()`: the CSV, streamed page by page, with v3's four headers. */
export const exportCsv = async (ctx: Ctx): Promise<Response> => {
	const sql = ctx.session.sql;
	const { currency, timezone } = await settingsFor(sql);
	const today = todayIn(timezone, clockFrom(ctx.config.appClock).now());

	// **The first page is read before the response exists** (D249): `lines()` does its first read
	// before its first yield, so this `next()` either returns the header line or throws — and a throw
	// here is v3's 500 page, not a 200 whose body stops half way.
	const chunks = lines(sql, { currency });
	const head = await chunks.next();
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start: (controller) => {
			if (!head.done) controller.enqueue(encoder.encode(head.value));
		},
		pull: async (controller) => {
			const next = await chunks.next();
			if (next.done) controller.close();
			else controller.enqueue(encoder.encode(next.value));
		},
	});

	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/csv; charset=utf-8",
			"Cache-Control": SESSION_CACHE,
			"Content-Disposition": `attachment; filename="apotheke-${today}.csv"`,
		},
	});
};
