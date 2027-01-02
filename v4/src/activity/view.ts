// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The item history as HTML (plan §5 S2.2e-1): `modules/Activity/Views/ActivityView.php`, 197 lines —
// `FIELDS` `:18`, `ICONS` `:20`, `time()` `:75-88`, `text()` `:91-140` and `items()` `:143-157`. The
// page arm (`page()` `:160-190`) belongs to `/activity`, implemented in page.ts. The list the item page
// prints is shared with that page.
//
// `time()` is `j M Y, <time_format>` in the `timezone` setting: a stored UTC `Y-m-d H:i:s` read in the
// app's zone. Both formats are enums (`settings/definitions.ts`), so `H:i` and `g:i A` are the only
// two time shapes and the five date shapes are the only date ones; a stored value outside them keeps
// PHP's own formatting, which cannot be reached through the settings page.
//
// Every value is escaped exactly once, where v3 escapes it — `text()` prints `hl`-free markup
// (`<b>`, `<i>`, `“…”`) around escaped values, and the four `details` shapes are the item writer's
// (`{from,to,reason}`, `{changes:{field:[before,after]},reason}`) plus the photo/lending rows.

import { e } from "../html/escape";
import { icon } from "../html/icons";
import type { ActivityEntry } from "./log";

/** `ActivityView::FIELDS` `:18`: the `edited` row's field labels. */
const FIELDS: Readonly<Record<string, string>> = {
	name: "Name",
	category: "Category",
	notes: "Notes",
	value: "Purchase price",
	purchase_date: "Purchase date",
	expires_on: "Expires",
	serial: "Serial no.",
	barcode: "Barcode",
	tags: "Tags",
	min_qty: "Running low at",
};

/** `ActivityView::ICONS` `:20`. */
const ICONS: Readonly<Record<string, string>> = {
	restored: "undo",
	catalog_restored: "archive",
	merged: "merge",
	attachment: "paperclip",
	created: "plus",
	edited: "edit",
	moved: "pin",
	quantity: "box",
	photo: "camera",
	deleted: "trash",
	lent: "handoff",
	returned: "undo",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** The local wall clock in `zone` at the instant `utc` names; UTC when the zone is unknown. */
interface Wall {
	readonly day: number;
	readonly month: number;
	readonly year: number;
	readonly hour: number;
	readonly minute: number;
}

const wallIn = (zone: string, utc: string): Wall | null => {
	const at = new Date(`${utc.replace(" ", "T")}Z`);
	if (Number.isNaN(at.getTime())) {
		return null;
	}
	let effective = zone;
	try {
		new Intl.DateTimeFormat("en-CA", { timeZone: zone });
	} catch {
		effective = "UTC";
	}
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: effective,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(at);
	const at2 = (kind: string): number => Number(parts.find((part) => part.type === kind)?.value ?? "0");
	return {
		day: at2("day"),
		month: at2("month"),
		year: at2("year"),
		hour: at2("hour") % 24,
		minute: at2("minute"),
	};
};

/** `date('j M Y')` of a wall clock: `15 Jun 2026`. */
export const dayLabel = (wall: Wall): string => `${wall.day} ${MONTHS[wall.month - 1] ?? "Jan"} ${wall.year}`;

/** `date('H:i')` / `date('g:i A')`, the two `time_format` shapes. */
export const clockLabel = (wall: Wall, timeFormat: string): string => {
	if (timeFormat === "g:i A") {
		const hour = wall.hour % 12 === 0 ? 12 : wall.hour % 12;
		return `${hour}:${String(wall.minute).padStart(2, "0")} ${wall.hour < 12 ? "AM" : "PM"}`;
	}
	return `${String(wall.hour).padStart(2, "0")}:${String(wall.minute).padStart(2, "0")}`;
};

/** The history list, `ActivityView` `:64-157` over one request's settings. */
export class ActivityView {
	constructor(
		private readonly currency: string,
		private readonly timeFormat: string,
		private readonly timezone: string,
	) {}

	/** `time()` `:75-88`: a stored UTC time in the app's zone, or the raw value if it cannot be read. */
	time(utc: string): string {
		const wall = wallIn(this.timezone, utc);
		return wall === null ? utc : `${dayLabel(wall)}, ${clockLabel(wall, this.timeFormat)}`;
	}

	/** `text()` `:91-140`: one entry's sentence. */
	text(entry: ActivityEntry): string {
		const d = entry.details;
		const esc = (value: unknown): string =>
			e(typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
		const q = (value: unknown): string =>
			value === "" || value === null || value === undefined ? "<i>empty</i>" : `“${esc(value)}”`;
		const none = (value: unknown): string =>
			(typeof value === "string" || typeof value === "number" ? String(value) : "") === ""
				? "<i>none</i>"
				: `<b>${esc(value)}</b>`;
		const int = (value: unknown): number =>
			typeof value === "boolean"
				? value
					? 1
					: 0
				: typeof value === "number" || typeof value === "string"
					? Number.parseInt(String(value), 10) || 0
					: Array.isArray(value) && value.length > 0
						? 1
						: 0;
		const str = (value: unknown): string => (typeof value === "string" ? value : "");

		switch (entry.action) {
			case "created":
				return (
					`Created${d.location ? ` in <b>${esc(d.location)}</b>` : ""}${"quantity" in d ? ` · quantity ${int(d.quantity)}` : ""}` +
					`${"min_qty" in d ? ` · running low at ${int(d.min_qty)}` : ""}${d.photo ? " · with photo" : ""}` +
					`${d.tags ? ` · tags ${esc(Array.isArray(d.tags) ? (d.tags as unknown[]).join(", ") : String(d.tags))}` : ""}` +
					`${d.copied_from ? ` · copied from “${esc(d.copied_from)}”` : ""}`
				);
			case "edited": {
				const changes = (d.changes ?? {}) as Record<string, unknown>;
				const parts: string[] = [];
				for (const [key, rawChange] of Object.entries(changes)) {
					const label = FIELDS[key] ?? key.charAt(0).toUpperCase() + key.slice(1);
					const change = Array.isArray(rawChange) ? rawChange : [];
					const value = (v: unknown): string =>
						key === "value"
							? v === ""
								? "<i>empty</i>"
								: esc(`${typeof v === "string" ? v : ""} ${this.currency}`)
							: q(v);
					parts.push(
						`<li><span class="act-field">${esc(label)}</span> ${value(change[0] ?? "")} → ${value(change[1] ?? "")}</li>`,
					);
				}
				return `Edited${d.reason ? ` (${esc(d.reason)})` : ""}<ul class="act-changes">${parts.join("")}</ul>`;
			}
			case "moved":
				return `Moved from ${none(d.from ?? "")} to ${none(d.to ?? "")}${d.reason ? ` (${esc(d.reason)})` : ""}`;
			case "quantity":
				return `Quantity <b>${int(d.from ?? 0)}</b> → <b>${int(d.to ?? 0)}</b>`;
			case "photo": {
				const change = str(d.change);
				const labels: Record<string, string> = {
					added: "Added a photo",
					removed: "Removed the cover photo",
					replaced: "Replaced the cover photo",
					cover: "Chose a new cover photo",
					reordered: "Reordered photos",
					deleted: "Deleted a photo",
					edited: "Edited a photo",
				};
				let t = labels[change] ?? "Changed photos";
				if (change === "edited") {
					t += `${d.rotate ? ` · rotated ${int(d.rotate)}°` : ""}${"size" in d ? ` · ${esc(d.size)} px` : ""}`;
				}
				if ("count" in d) {
					t += ` · ${int(d.count)} total`;
				}
				return t;
			}
			case "lent":
				return (
					`${d.before ? "Lending changed: now with " : "Lent to "}<b>${esc(d.to ?? "")}</b>` +
					`${d.at ? ` on ${esc(d.at)}` : ""}${d.due ? ` · due ${esc(d.due)}` : ""}`
				);
			case "returned":
				return (
					`Returned by <b>${esc(d.from ?? "")}</b>` +
					("days" in d ? ` after ${int(d.days)} day${int(d.days) === 1 ? "" : "s"}` : "")
				);
			case "attachment":
				return `${str(d.change) === "removed" ? "Removed attachment " : "Attached "}“${esc(d.file ?? "")}”`;
			case "merged": {
				let t = `Merged <b>“${esc(d.from ?? "")}”</b> into this item`;
				const qty = Array.isArray(d.quantity) ? d.quantity : [];
				if (qty.length > 1 && qty[0] !== qty[1]) {
					t += ` · quantity <b>${int(qty[0])}</b> → <b>${int(qty[1])}</b>`;
				}
				if (d.photos) {
					t += ` · ${int(d.photos)} photo${int(d.photos) === 1 ? "" : "s"}`;
				}
				if (d.attachments) {
					t += ` · ${int(d.attachments)} attachment${int(d.attachments) === 1 ? "" : "s"}`;
				}
				if (d.filled) {
					t += ` · filled in ${esc(Array.isArray(d.filled) ? (d.filled as unknown[]).join(", ") : String(d.filled))}`;
				}
				if (d.lending === "copied") {
					t += " · loan taken over";
				}
				return t;
			}
			case "restored":
				return "Restored (deleting was undone)";
			case "catalog_restored":
				return (
					"Replaced the whole catalog with a backup" +
					(d.backup ? " · the catalog before it was kept as a backup" : "")
				);
			case "deleted":
				return `Deleted${d.location ? ` from <b>${esc(d.location)}</b>` : ""}`;
			default:
				return e(entry.action);
		}
	}

	/** `items()` `:143-157`: the `<ol>` the item page prints. */
	items(entries: readonly ActivityEntry[], withItem: boolean): string {
		let out = '<ol class="activity">';
		for (const entry of entries) {
			out += `<li class="act act-${e(entry.action)}"><span class="act-ic">${icon(ICONS[entry.action] ?? "clock")}</span><div class="act-body">`;
			if (withItem) {
				out +=
					entry.exists && entry.itemId !== null
						? `<a class="act-item" href="/item/${entry.itemId}">${e(entry.itemName)}</a>`
						: `<span class="act-item act-gone">${e(entry.itemName)}</span>`;
			}
			out +=
				`<div class="act-text">${this.text(entry)}</div><time datetime="${e(entry.createdAt.replace(/ /g, "T"))}Z">${e(this.time(entry.createdAt))}</time>` +
				`${entry.actor ? ` <span class="act-by">· ${e(entry.actor)}</span>` : ""}</div></li>`;
		}
		return `${out}</ol>`;
	}
}
