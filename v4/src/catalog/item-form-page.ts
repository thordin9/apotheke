// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The add and edit forms (plan §5 S2.2e-2, D450): `modules/Catalog/Controllers/ItemController.php` —
// `create()` `:34-53`, `edit()` `:83-94`, `form()` `:284-295`, `defaults()` `:298-313` — over
// `catalog/item-view.ts`'s `form()` `:205-317`, `taxonomy/repo.ts` and `taxonomy/tags.ts`. The four
// rows are `routes.generated.ts:49` `new` and `:51` `item/([0-9]+)/edit` plus their HEADs `:125`/`:127`;
// `new` is `create`, not `view` — a role that may only read gets a 403 there, and the capture holds it.
//
// Both forms post to `/save`, which answers 501 until `e-3`. That is accepted by D450 (`main` is
// frozen at `4a187d0f` and v4 serves nobody), and what must not happen is a captured answer asserting
// a shape v3 never sends: every byte here is v3's, including the submit button's `after` values.
//
// `FormAutofill::attrs()` `:22` is the seam v4 cannot fill yet: autofill is a Phase-4 module, so
// `formAutofill()` answers null and the form renders as v3 renders it with autofill off — which is
// also the app's default, and therefore what the capture holds. The branch itself is ported (the
// template is one function) and is unit-tested in `item-form.spec.ts`; D442's class, named.
//
// A missing item goes through `ItemController::missing()` `:329-335`, shared with `show()`, which
// answers the ERROR PAGE at 404 on both arms (D446). `edit()` returns it, it does not throw.

import { Calendar } from "../catalog/calendar";
import { barcode as barcodeOf, moneyInput } from "../catalog/item-input";
import { int, itemViewFor, missing, settingsFor, str } from "../catalog/item-page";
import { getItem } from "../catalog/item-repo";
import type { AutofillAttrs, ItemFormVals } from "../catalog/item-view";
import type { Sql } from "../db/sql";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import type { Kind } from "../taxonomy/repo";
import { defaultId, kindConfig, all as taxonomyAll, get as taxonomyGet } from "../taxonomy/repo";
import { inUse } from "../taxonomy/tags";

/**
 * `FormAutofill::attrs()` `:22`, as this Worker can answer it: null.
 *
 * v3 decides with `AutofillService::enabled()` `:91-94` (`autofill_enabled` and a non-empty
 * `autofill_url`) and the role's `create` permission (`Services.php:839-848`). v4 has neither the
 * module nor a stored endpoint until Phase 4, so the honest answer is the one v3 gives when autofill
 * is off — and that is exactly the state the capture records. The signature is v3's so the branch it
 * feeds does not have to be rewritten when the module lands.
 */
const formAutofill = (): AutofillAttrs | null => null;

/** `ctype_digit($v)`: ASCII digits only, and not the empty string. */
const ctypeDigit = (value: string): boolean => /^[0-9]+$/.test(value);

/** `create()`'s `$pick` closure `:37-41`: a digit that resolves wins, else the kind's default. */
const pick = async (sql: Sql, kind: Kind, params: URLSearchParams): Promise<number | null> => {
	const value = str(params, kindConfig(kind).param);
	if (ctypeDigit(value) && (await taxonomyGet(sql, kind, Number(value))) !== null) {
		return Number(value);
	}
	return defaultId(sql, kind);
};

/** `defaults()` `:298-313`, legacy `new_item_defaults()`. */
const defaults = (values: Readonly<Record<string, unknown>>, today: string) => {
	const months = values["default_expiry_months"];
	return {
		quantity: Math.trunc(Number(values["default_quantity"] ?? 0)),
		min_qty:
			values["default_min_qty"] === null || values["default_min_qty"] === undefined
				? ""
				: String(values["default_min_qty"]),
		tags: String(values["default_tags"] ?? ""),
		notes: String(values["default_notes"] ?? ""),
		value: "",
		purchase_date:
			values["default_purchase_today"] === true || values["default_purchase_today"] === 1 ? today : "",
		expires_on: months === null || months === undefined ? "" : addMonths(today, Math.trunc(Number(months))),
	};
};

/**
 * `(new DateTimeImmutable($today))->modify('+' . $months . ' months')`: whole months added to a date,
 * overflowing the way PHP does — 2026-01-31 plus a month is 2026-03-03, not a clamped 2026-02-28.
 * `Date.UTC` normalises the same way, which is why the day is passed through unchanged.
 */
export const addMonths = (date: string, months: number): string => {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const total = y * 12 + (m - 1) + months;
	const at = new Date(Date.UTC(Math.floor(total / 12), total % 12, d));
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
};

/** `ItemController::create()` `:34-53`: the add form, with its defaults and a "Saved …" toast. */
export const itemCreate = async (ctx: Ctx): Promise<Response> => {
	const sql = ctx.session.sql;
	const params = ctx.url.searchParams;
	const values = await (await settingsFor(ctx)).values();
	const calendar = new Calendar(
		clockFrom(ctx.config.appClock).now(),
		String(values["timezone"] ?? "UTC"),
		Number(values["expiry_soon_days"] ?? 30),
	);

	const vals: ItemFormVals = {
		name: "",
		location_id: await pick(sql, "location", params),
		new_location: "",
		category_id: await pick(sql, "category", params),
		new_category: "",
		serial: "",
		barcode: barcodeOf(str(params, "barcode")),
		...defaults(values as Readonly<Record<string, unknown>>, calendar.today()),
	};
	// `:47-51`: the three fields autofill may pre-fill, in this order, and only when a value is absent
	// for them — `?cat=` given means the category is the reader's choice, not a default.
	const afDefaults = Object.entries({
		category: !params.has("cat") && vals.category_id !== null,
		tags: (vals.tags ?? "") !== "",
		notes: (vals.notes ?? "") !== "",
	})
		.filter(([, on]) => on)
		.map(([name]) => name);
	vals.af_defaults = afDefaults;

	const saved = params.has("saved") ? await getItem(sql, int(params, "saved")) : null;
	const toast = saved === null ? null : `Saved “${saved.name}”`;

	await ctx.session.ensureToken();
	const view = itemViewFor(ctx, values, calendar);
	return html(
		view.form(
			null,
			vals,
			await taxonomyAll(sql, "location"),
			await taxonomyAll(sql, "category"),
			await inUse(sql),
			formAutofill(),
			null,
			toast,
		),
	);
};

/** `ItemController::edit()` `:83-94`: the edit form for an item that exists, or the error page. */
export const itemEdit = async (ctx: Ctx): Promise<Response> => {
	const matched = /^\/item\/(\d+)\/edit$/.exec(ctx.path);
	if (matched === null) {
		return missing(ctx);
	}
	const sql = ctx.session.sql;
	const it = await getItem(sql, Number(matched[1]));
	if (it === null) {
		return missing(ctx);
	}
	const values = await (await settingsFor(ctx)).values();
	const calendar = new Calendar(
		clockFrom(ctx.config.appClock).now(),
		String(values["timezone"] ?? "UTC"),
		Number(values["expiry_soon_days"] ?? 30),
	);

	const vals: ItemFormVals = {
		...it,
		name: it.name,
		quantity: it.quantity,
		new_location: "",
		new_category: "",
		tags: it.tags.map((tag) => tag.name).join(", "),
		value: moneyInput(it.value_cents),
		purchase_date: it.purchase_date ?? "",
		expires_on: it.expires_on ?? "",
		min_qty: it.min_qty === null ? "" : String(it.min_qty),
	};

	await ctx.session.ensureToken();
	const view = itemViewFor(ctx, values, calendar);
	return html(
		view.form(
			it,
			vals,
			await taxonomyAll(sql, "location"),
			await taxonomyAll(sql, "category"),
			await inUse(sql),
			formAutofill(),
			null,
			ctx.url.searchParams.has("copied") ? "Copy created – edit it here" : null,
		),
	);
};
