// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The item page (plan §5 S2.2e-1): `modules/Catalog/Views/ItemView.php`, 623 lines, of which this file
// ports `item()` `:61-193` and the helpers it prints — `date()` `:420-428`, `lendDue()` `:431-436`,
// `lowBadge()` `:438-441`, `chipLarge()` `:443-455`, `trail()` `:462-486`, `expiryBadge()` `:484-494`,
// `attachmentsBox()` `:501-532`, `bytes()` `:534-544` and `lendSection()` `:546-575`. The form
// (`form()` `:196-418`), the picker (`picker()` `:576-600`) and the autofill block (`analyze()` `:607`)
// are S2.2e-2 and are not here.
//
// The whitespace is the point (§4 rule 1), and the PHP template's `?>` artifacts are reproduced rather
// than tidied: a closing tag swallows exactly one newline, so a `<?php … ?>` line that stands on its
// own prints its leading spaces and then the next line's leading spaces with no newline between them.
// `test/http/item.spec.ts` compares every byte against the capture, so this is measured, not argued.
//
// Two values are the REQUEST's, not the view's (D441): the shell's CSRF token and the reader's own
// body classes — a viewer's item page carries `role-viewer no-create …`, because `Page::start()` appends
// `Viewer::bodyClass()` to the page's own class. The caller passes `pageSettings(ctx)` with
// `bodyClasses` filled from the session, as every other ported page does.

import type { ActivityEntry } from "../activity/log";
import type { ActivityView } from "../activity/view";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { type PageSettings, pageEnd, pageStart } from "../html/page";
import { render as renderMarkdown } from "../notes/markdown";
import { kindConfig } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";
import type { Calendar } from "./calendar";
import type { ItemAttachment, ItemFull, ItemPhoto } from "./item-repo";
import type { ListView } from "./list-view";

/** `ItemView::ATTACH_TYPES` `:31`. */
const ATTACH_TYPES: Readonly<Record<string, readonly [string, string]>> = {
	pdf: ["application/pdf", "PDF"],
	jpg: ["image/jpeg", "JPEG"],
	png: ["image/png", "PNG"],
	webp: ["image/webp", "WebP"],
};

/** `ItemView`'s `$settings` array (`Services.php:826-829`). */
export interface ItemSettings {
	readonly currency: string;
	readonly dateFormat: string;
	readonly maxPhotos: number;
	/** `ImageStore::maxUpload()` `:47-50`: `max_upload_mb * 1024 * 1024`. */
	readonly maxUpload: number;
	readonly undoSeconds: number;
	readonly attachMaxPerItem: number;
	readonly attachTypes: string;
	readonly attachMaxMb: number;
	readonly lendDueDays: number | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Add calendar days to a `Y-m-d`. */
const addDays = (date: string, days: number): string => {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const at = new Date(Date.UTC(y, m - 1, d + days));
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The item page over one request's settings, shell and calendar. */
export class ItemView {
	constructor(
		private readonly shell: PageSettings,
		private readonly list: ListView,
		private readonly calendar: Calendar,
		private readonly activity: ActivityView,
		private readonly settings: ItemSettings,
	) {}

	/** `date()` `:420-428`: a `Y-m-d` date in the `date_format` setting; anything else unchanged. */
	date(ymd: string | null): string {
		const value = ymd ?? "";
		if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
			return value;
		}
		const [y, m, d] = value.split("-").map(Number) as [number, number, number];
		switch (this.settings.dateFormat) {
			case "d.m.Y":
				return `${pad2(d)}.${pad2(m)}.${y}`;
			case "d/m/Y":
				return `${pad2(d)}/${pad2(m)}/${y}`;
			case "m/d/Y":
				return `${pad2(m)}/${pad2(d)}/${y}`;
			case "j M Y":
				return `${d} ${MONTHS[m - 1] ?? "Jan"} ${y}`;
			default:
				return `${y}-${pad2(m)}-${pad2(d)}`;
		}
	}

	/** `lendDue()` `:431-436`: today + `lend_due_days`, or `''`. */
	lendDue(): string {
		const days = this.settings.lendDueDays;
		return days === null ? "" : addDays(this.calendar.today(), days);
	}

	/** `lowBadge()` `:438-441`. */
	static lowBadge(): string {
		return `<span class="lowbadge" role="status">${icon("alert")} Running low</span>`;
	}

	/** `chipLarge()` `:443-455`: the big location or category chip, or its "none" form. */
	chipLarge(kind: "location" | "category", id: number | null, name: string): string {
		const config = kindConfig(kind);
		const cls = `chip chip-${kind} chip-lg`;
		if (id === null) {
			return `<span class="${cls} chip-muted">${e(config.none)}</span>`;
		}
		return `<a class="${cls}" href="/?${config.param}=${id}" data-${config.param}="${id}">${icon(config.icon)} ${e(name)}</a>`;
	}

	/** `trail()` `:462-486`: the location chip after its parents. */
	trail(id: number | null, name: string, byId: ReadonlyMap<number, TreeRow>): string {
		const chip = this.chipLarge("location", id, name);
		if (id === null) {
			return chip;
		}
		const up: Array<{ id: number; name: string }> = [];
		let parent = byId.get(id)?.parent_id ?? null;
		while (parent !== null && byId.has(parent) && up.length <= 7) {
			const row = byId.get(parent) as TreeRow;
			up.unshift({ id: parent, name: row.name });
			parent = row.parent_id;
		}
		if (up.length === 0) {
			return chip;
		}
		let out = '<span class="loctrail" id="loctrail">';
		for (const ancestor of up) {
			out += `<a class="chip chip-location chip-lg chip-parent" href="/?loc=${ancestor.id}">${e(ancestor.name)}</a><span class="trail-sep" aria-hidden="true">›</span>`;
		}
		return `${out}${chip}</span>`;
	}

	/** `expiryBadge()` `:484-494` (`:485`): `Expired` / `Expires in 5 days`, or `''`. */
	expiryBadge(it: ItemFull): string {
		const state = this.calendar.expiryState(it.expires_on);
		if (state === "") {
			return "";
		}
		const days = this.calendar.days(it.expires_on as string);
		const text =
			state === "expired"
				? "Expired"
				: days === 0
					? "Expires today"
					: `Expires in ${days} day${days === 1 ? "" : "s"}`;
		return `<span class="expbadge is-${state}">${icon(state === "expired" ? "alert" : "clock")} ${text}</span>`;
	}

	/** `attachmentsBox()` `:501-532`: the list and the upload form. */
	attachmentsBox(id: number, list: readonly ItemAttachment[]): string {
		const tok = e(this.shell.csrf);
		const max = this.settings.attachMaxPerItem;
		const allowed =
			this.settings.attachTypes === "pdf"
				? ["pdf"]
				: this.settings.attachTypes === "images"
					? ["jpg", "png", "webp"]
					: Object.keys(ATTACH_TYPES);
		const accept = allowed.map((ext) => ATTACH_TYPES[ext]?.[0] ?? "").join(",");
		const types = allowed.map((ext) => ATTACH_TYPES[ext]?.[1] ?? "").join(", ");
		let out = `<details class="photos-box att-box" id="attachments"${list.length > 0 ? " open" : ""}><summary>${icon("paperclip")} Attachments <span class="muted-n">${list.length}/${max}</span></summary>`;
		if (list.length > 0) {
			out += '<ul class="att-list">';
			for (const attachment of list) {
				out +=
					`<li class="att" data-id="${attachment.id}"><a class="att-dl" href="/attachment/${attachment.id}" download>` +
					`${icon(attachment.mime === "application/pdf" ? "file" : "image")}<span class="att-name">${e(attachment.name)}</span><small>${e(ItemView.bytes(attachment.size))}</small></a>` +
					`<form method="post" action="/item/${id}/attachments/${attachment.id}/delete" data-confirm="Delete “${e(attachment.name)}”?"><input type="hidden" name="csrf" value="${tok}">` +
					`<button class="pbtn pbtn-del" aria-label="Delete ${e(attachment.name)}">${icon("trash")}</button></form></li>`;
			}
			out += "</ul>";
		}
		if (list.length < max) {
			out +=
				`<form method="post" action="/item/${id}/attachments" enctype="multipart/form-data" class="att-add" id="attadd"><input type="hidden" name="csrf" value="${tok}">` +
				`<label class="btn"><input type="file" name="files[]" multiple accept="${e(accept)}" class="file" id="att-file">${icon("paperclip")} Attach files</label>` +
				`<button class="btn btn-primary" id="att-upload">${icon("check")} Upload</button>` +
				`<p class="hint">${e(types)} · max ${this.settings.attachMaxMb} MB each</p></form>`;
		}
		return `${out}</details>`;
	}

	/** `bytes()` `:534-544`. */
	static bytes(n: number): string {
		if (n < 1024) {
			return `${n} B`;
		}
		if (n < 1024 * 1024) {
			return `${Math.round(n / 1024)} KB`;
		}
		// `number_format($n / 1048576, 1)`: one decimal, thousands separated by `,`.
		const mb = (n / 1048576).toFixed(1);
		const [whole, fraction] = mb.split(".") as [string, string];
		return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction} MB`;
	}

	/** `lendSection()` `:546-575`: the status and Return, or the form to lend it. */
	lendSection(it: ItemFull): string {
		const id = it.id;
		const tok = e(this.shell.csrf);
		const today = this.calendar.today();
		const lentTo = it.lent_to;
		const form = (button: string): string =>
			`<form method="post" action="/item/${id}/lend" class="lendform" id="lendform">` +
			`<input type="hidden" name="csrf" value="${tok}">` +
			`<label class="field"><span>Lent to</span><input type="text" name="lent_to" id="lent_to" required maxlength="100" autocomplete="name" value="${e(lentTo ?? "")}" placeholder="Name"></label>` +
			`<div class="lendrow"><label class="field"><span>On</span><input type="date" name="lent_at" id="lent_at" max="${today}" value="${e(it.lent_at ?? today)}"></label>` +
			`<label class="field"><span>Due back <em>optional</em></span><input type="date" name="lent_due" id="lent_due" value="${e(lentTo !== null ? (it.lent_due ?? "") : this.lendDue())}"></label></div>` +
			`<button class="btn btn-primary btn-wide" id="lend-save">${icon("handoff")} ${button}</button></form>`;
		if (lentTo === null) {
			return `<details class="lendbox" id="lending"><summary>${icon("handoff")} Lend this item</summary>${form("Mark as lent")}</details>`;
		}
		const late = this.calendar.isOverdue(it.lent_to, it.lent_due);
		return (
			`<section class="lendbox is-out${late ? " is-overdue" : ""}" id="lending" aria-labelledby="lend-title">` +
			`<h2 id="lend-title">${icon(late ? "alert" : "handoff")} ${late ? "Overdue" : "Lent out"}</h2>` +
			`<p class="lendinfo">With <b>${e(lentTo)}</b> since ${e(this.date(it.lent_at))}` +
			`${it.lent_due !== null ? ` · due back <b>${e(this.date(it.lent_due))}</b>` : ""}</p>` +
			`<form method="post" action="/item/${id}/return"><input type="hidden" name="csrf" value="${tok}">` +
			`<button class="btn btn-primary btn-wide" id="lend-return">${icon("undo")} Mark as returned</button></form>` +
			`<details class="lendedit"><summary>Change</summary>${form("Save")}</details></section>`
		);
	}

	/**
	 * `item()` `:61-193`. `history` is already `array_slice(…, 0, 10)`; `historyMore` is `count > 10`;
	 * `cur` is `max(0, int)` and is clamped to the last photo here.
	 */
	item(
		it: ItemFull,
		photos: readonly ItemPhoto[],
		cur: number,
		history: readonly ActivityEntry[],
		historyMore: boolean,
		attachments: readonly ItemAttachment[],
		toast: string | null,
		locationsById: ReadonlyMap<number, TreeRow>,
	): string {
		const head = pageStart(this.shell, it.name, "page-item");
		const id = it.id;
		const n = photos.length;
		const at = n > 0 ? Math.min(cur, n - 1) : 0;
		const tok = e(this.shell.csrf);
		const maxPhotos = this.settings.maxPhotos;
		const out: string[] = [];

		out.push(
			'<header class="top top-simple">\n  <div class="bar">\n' +
				`    <a class="btn btn-ghost btn-round" href="/" data-back aria-label="Back">${icon("back")}</a>\n` +
				'    <h1 class="title-sm">Item</h1>\n    ' +
				this.list.favButton(id, it.name, it.favourite !== 0, `/item/${id}`) +
				'  </div>\n</header>\n<main class="wrap narrow">\n  ',
		);

		if (n > 0) {
			const photo = photos[at] as ItemPhoto;
			out.push(
				`  <div class="gallery" id="gallery" data-count="${n}" data-index="${at}">` +
					"\n" +
					`    <a class="hero" id="hero" href="/media/full/${e(photo.file)}" target="_blank" rel="noopener">` +
					"\n" +
					`      <img id="hero-img" src="/media/full/${e(photo.file)}" alt="${e(it.name)} – photo ${at + 1} of ${n}" decoding="async">` +
					"\n" +
					"    </a>\n",
			);
			out.push("    "); // `<?php if ($n > 1): ?>`
			if (n > 1) {
				out.push(
					`    <a class="gal-nav gal-prev" id="gal-prev" href="/item/${id}?p=${(at - 1 + n) % n}" aria-label="Previous photo">${icon("back")}</a>\n` +
						`    <a class="gal-nav gal-next" id="gal-next" href="/item/${id}?p=${(at + 1) % n}" aria-label="Next photo">${icon("back")}</a>\n` +
						`    <span class="gal-count" id="gal-count" aria-live="polite">${at + 1} / ${n}</span>\n` +
						"    ", // the `<?php endif; ?>` line, printed inside the branch
				);
			}
			out.push("  </div>\n");
			out.push("  "); // `<?php if ($n > 1): ?>` (thumbs)
			if (n > 1) {
				out.push(
					'  <nav class="thumbs" aria-label="Photos">\n    ' +
						photos
							.map(
								(p, i) =>
									`    <a href="/item/${id}?p=${i}" data-i="${i}" data-full="/media/full/${e(p.file)}"${i === at ? ' aria-current="true"' : ""} aria-label="Photo ${i + 1}${i === 0 ? " (cover)" : ""}"><img src="/media/thumb/${e(p.file)}" alt="" loading="lazy"></a>\n    `,
							)
							.join("") +
						"  </nav>\n" +
						"  ", // the `<?php endif; ?>` line
				);
			}
			out.push("  "); // `  <?php else: ?>` — its indent prints in this branch
		} else {
			out.push(
				`  <a class="hero hero-empty" href="/item/${id}/edit">${icon("camera")}<span>Add a photo</span></a>\n`,
			);
			out.push("  "); // `  <?php endif; ?>` of the photo block, in the else branch
		}
		out.push(`  <h2 class="item-name">${e(it.name)}</h2>\n`);
		out.push('  <div class="item-meta">\n    ');
		out.push(this.trail(it.location_id, it.location, locationsById));
		out.push("    ");
		out.push(this.chipLarge("category", it.category_id, it.category));
		out.push("  </div>\n");

		out.push("  "); // `<?php if (min_qty !== null): ?>`
		if (it.min_qty !== null) {
			out.push(
				`  <div class="lowbox${it.quantity <= it.min_qty ? " is-low" : ""}" id="lowbox" data-min="${it.min_qty}">${ItemView.lowBadge()}<span class="hint">Alert at ${it.min_qty} or fewer</span></div>\n` +
					"  ", // the `<?php endif; ?>` line
			);
		}

		out.push(
			`  <div class="qty qty-lg" data-id="${id}">\n` +
				`    <button type="button" class="qbtn" data-delta="-1" aria-label="Decrease"${it.quantity <= 0 ? " disabled" : ""}>${icon("minus")}</button>\n` +
				`    <output class="qval">${it.quantity}</output>\n` +
				`    <button type="button" class="qbtn" data-delta="1" aria-label="Increase">${icon("plus")}</button>\n` +
				"  </div>\n",
		);

		out.push("  "); // `<?php if (!empty($it['tags'])): ?>`
		if (it.tags.length > 0) {
			out.push(
				`  <ul class="tags" aria-label="Tags">\n    ` +
					it.tags
						.map((tag) => `<li><a class="tagchip" href="/?tag=${tag.id}">#${e(tag.name)}</a></li>`)
						.join("") +
					"  </ul>\n" +
					"  ", // the `<?php endif; ?>` line
			);
		}

		out.push("  "); // `<?php $facts = …; ?>`
		out.push("  "); // `<?php if ($facts !== []): ?>`
		const facts = (
			[
				["Price", this.list.money(it.value_cents)],
				["Purchased", this.date(it.purchase_date)],
				["Expires", this.date(it.expires_on)],
				["Serial no.", it.serial],
				["Barcode", it.barcode],
			] as Array<readonly [string, string]>
		).filter(([, value]) => value !== "");
		if (facts.length > 0) {
			out.push(
				'  <dl class="facts" id="facts">\n    ' +
					facts
						.map(
							([key, value]) =>
								`<div><dt>${e(key)}</dt><dd${key === "Serial no." ? ' class="mono"' : ""}>${e(value)}${key === "Expires" ? ` ${this.expiryBadge(it)}` : ""}</dd></div>`,
						)
						.join("") +
					"  </dl>\n" +
					"  ", // the `<?php endif; ?>` line
			);
		}

		out.push("  "); // `<?php if (notes !== ''): ?>`
		if (it.notes.trim() !== "") {
			out.push(`  <div class="notes md" id="notes">${renderMarkdown(it.notes)}</div>\n  `);
		}

		out.push("  "); // `<?= $this->attachmentsBox(…) ?>`
		out.push(this.attachmentsBox(id, attachments));
		out.push('  <details class="photos-box" id="photos">\n');
		out.push(
			`    <summary>${icon("image")} Photos <span class="muted-n">${n}/${maxPhotos}</span></summary>\n`,
		);
		out.push("    "); // `<?php if ($n > 0): ?>`
		if (n > 0) {
			out.push(`    <ul class="pm-list" id="pm-list" data-order="/item/${id}/photos/order">\n      `);
			for (let i = 0; i < n; i += 1) {
				const p = photos[i] as ItemPhoto;
				const act = `/item/${id}/photos/${p.id}/`;
				out.push(
					`      <li class="pm${i === 0 ? " is-cover" : ""}" data-id="${p.id}">\n` +
						`        <img src="/media/thumb/${e(p.file)}" alt="Photo ${i + 1}" loading="lazy">\n` +
						`        ${i === 0 ? '<span class="pm-badge">Cover</span>' : ""}` +
						`        ${n > 1 ? `<span class="pm-drag" role="img" aria-label="Drag to reorder photo ${i + 1}" title="Drag to reorder">${icon("menu")}</span>` : ""}` +
						`        <a class="pbtn pm-edit" href="/item/${id}/photos/${p.id}/edit" id="pm-edit-${i}" aria-label="Crop or rotate photo ${i + 1}">${icon("edit")}</a>\n` +
						'        <div class="pm-btns">\n' +
						`          <form method="post" action="${act}left"><input type="hidden" name="csrf" value="${tok}"><button class="pbtn" aria-label="Move photo ${i + 1} left"${i === 0 ? " disabled" : ""}>${icon("back")}</button></form>\n` +
						`          <form method="post" action="${act}cover"><input type="hidden" name="csrf" value="${tok}"><button class="pbtn" aria-label="Make photo ${i + 1} the cover"${i === 0 ? " disabled" : ""}>${icon("star")}</button></form>\n` +
						`          <form method="post" action="${act}right"><input type="hidden" name="csrf" value="${tok}"><button class="pbtn pbtn-r" aria-label="Move photo ${i + 1} right"${i === n - 1 ? " disabled" : ""}>${icon("back")}</button></form>\n` +
						`          <form method="post" action="${act}delete" data-confirm="Delete this photo?"><input type="hidden" name="csrf" value="${tok}"><button class="pbtn pbtn-del" aria-label="Delete photo ${i + 1}">${icon("trash")}</button></form>\n` +
						"        </div>\n      </li>\n" +
						"      ", // the `<?php endforeach; ?>` line
				);
			}
			out.push("    </ul>\n" + "    ");
		}
		out.push("    "); // `<?php if ($n < $maxPhotos): ?>`
		if (n < maxPhotos) {
			out.push(
				`    <form method="post" action="/item/${id}/photos" enctype="multipart/form-data" class="pm-add" id="photoadd">\n` +
					`      <input type="hidden" name="csrf" value="${tok}">\n` +
					`      <input type="hidden" name="MAX_FILE_SIZE" value="${this.settings.maxUpload}">\n` +
					`      <label class="btn"><input type="file" name="photos[]" accept="image/*" capture="environment" class="file" id="photoadd-cam">${icon("camera")} Take photo</label>\n` +
					`      <label class="btn"><input type="file" name="photos[]" accept="image/*" multiple class="file" id="photoadd-lib">${icon("image")} Add from library</label>\n` +
					'      <noscript><button class="btn btn-primary">Upload</button></noscript>\n' +
					'      <p class="hint pm-status" id="photoadd-status" role="status" hidden></p>\n' +
					"    </form>\n" +
					"    ", // the `<?php endif; ?>` line
			);
		}
		out.push("  </details>\n");

		out.push("  "); // `<?= $this->lendSection($it) ?>`
		out.push(this.lendSection(it));

		out.push(
			'  <div class="item-links">\n' +
				`    <a class="btn btn-sm" href="/item/${id}/label">${icon("qr")} QR label</a>\n` +
				`    <form method="post" action="/item/${id}/duplicate" class="dupform" id="dupform">\n` +
				`      <input type="hidden" name="csrf" value="${tok}">\n` +
				"      ", // the `<?php if ($n > 0): ?>` line
		);
		if (n > 0) {
			out.push(
				'<label class="check"><input type="checkbox" name="photos" value="1" id="dup-photos"> with photos</label>',
			);
		}
		out.push(
			`      <button class="btn btn-sm" id="dup-btn">${icon("copy")} Duplicate</button>\n` +
				"    </form>\n" +
				`    <a class="btn btn-sm" href="/item/${id}/merge" id="merge-link">${icon("merge")} Merge…</a>\n` +
				"  </div>\n",
		);

		out.push("  "); // `<?php if ($history !== []): ?>`
		if (history.length > 0) {
			out.push(
				'  <section class="history" id="history" aria-labelledby="hist-title">\n' +
					`    <h2 id="hist-title">${icon("clock")} History</h2>\n` +
					"    ",
			);
			out.push(this.activity.items(history, false));
			out.push("    "); // `    <?php if ($historyMore): ?>`
			if (historyMore) {
				out.push(`<a class="btn btn-sm" href="/activity?item=${id}" id="hist-more">Full history</a>`);
			}
			out.push("  </section>\n" + "  ");
		}

		out.push(
			`  <p class="times">Added ${e(this.activity.time(it.created_at))}` +
				`${it.updated_at !== it.created_at ? ` · Updated ${e(this.activity.time(it.updated_at))}` : ""}</p>\n` +
				'  <section class="danger-zone" id="danger-zone" aria-label="Delete">\n' +
				`    <form method="post" action="/item/${id}/delete" data-confirm="Delete “${e(it.name)}”?${this.settings.undoSeconds > 0 ? ` You can undo this for ${this.settings.undoSeconds} seconds.` : " This cannot be undone."}">\n` +
				`      <input type="hidden" name="csrf" value="${tok}">\n` +
				`      <button class="btn btn-danger" aria-label="Delete item">${icon("trash")} Delete item</button>\n` +
				"    </form>\n" +
				"  </section>\n" +
				"</main>\n",
		);

		if (toast !== null) {
			out.push(`<div class="toast" role="status">${e(toast)}</div>`);
		}
		out.push(
			'<div class="actionbar">\n  <div class="actionbar-in one">\n' +
				`    <a class="btn btn-primary" href="/item/${id}/edit" id="item-edit">${icon("edit")} Edit</a>\n` +
				"  </div>\n</div>\n",
		);

		return head + out.join("") + pageEnd();
	}
}
