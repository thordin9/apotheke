// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The Manage pages (plan §5 S2.2d): `modules/Taxonomy/Views/ManageView.php`, 203 lines — `manage()`
// `:22-116`, `confirmDelete()` `:122-166`, `tabs()` `:168-177` and `parentOptions()` `:185-202`.
//
// The markup is legacy's, copied so the output is byte-identical; every value is escaped exactly
// where v3 escapes it (`Page::e()`), and nowhere else. The whitespace is the point (§4 rule 1): a PHP
// `?>` swallows exactly one newline, so a block that stands on its own line prints its leading spaces
// and the next line's, which is why the "Inside" select sits eight spaces in. `test/http/taxonomy.spec.ts`
// compares every byte against the capture.
//
// `parentOptions()` is the one piece with logic rather than layout: it offers "Top level" plus every
// location EXCEPT `$self` and its subtree, which it finds by walking `$list` in tree order and
// skipping every row deeper than the one it matched. Doing it by id (`subtreeIds()`) would need a
// second read and would order the answer differently; v3 walks the list, so this walks the list.

import { optionLabel } from "../catalog/list-view";
import { e } from "../html/escape";
import { icon } from "../html/icons";
import { type MenuViewer, menu } from "../html/menu";
import { type PageSettings, pageEnd, pageStart } from "../html/page";
import { type Kind, kindConfig, MAX_DEPTH } from "./repo";
import type { TreeRow } from "./tree";

/** One entry as the Manage page prints it; `children`/`parent_name` are the delete page's extras. */
export interface ManageEntry extends TreeRow {
	readonly children?: number;
	readonly parent_name?: string;
}

export class ManageView {
	constructor(
		private readonly shell: PageSettings,
		private readonly viewer: MenuViewer | null,
	) {}

	/** `manage()` `:22-116`: the list, its add form and its inline edit forms. */
	manage(
		kind: Kind,
		list: readonly TreeRow[],
		unassigned: number,
		error: string | null,
		toast: string | null,
	): string {
		const t = kindConfig(kind);
		const head = pageStart(this.shell, t.Many, "page-locs");
		const tok = e(this.shell.csrf);
		const base = t.path;
		let body =
			'<header class="top top-simple">\n  <div class="bar">\n    <a class="btn btn-ghost btn-round" href="/" aria-label="Back">';
		body += icon("back");
		body += '</a>\n    <h1 class="title-sm">Manage</h1>\n    ';
		body += menu(this.shell, this.viewer);
		body += "  </div>\n  ";
		body += ManageView.tabs(kind);
		body += `</header>\n<main class="wrap narrow">\n  <form method="post" action="${base}" class="addloc" id="addloc">\n    <input type="hidden" name="csrf" value="${tok}">\n    <input type="text" name="name" required maxlength="120" autocomplete="off" autocorrect="off" enterkeyhint="done" placeholder="New ${e(t.one)}, e.g. ${e(t.example)}" aria-label="New ${e(t.one)} name">\n    <button class="btn btn-primary">`;
		body += icon("plus");
		body += " Add</button>\n    ";
		if (kind === "location" && list.length > 0) {
			body += `    <label class="field addloc-parent"><span>Inside</span><select name="parent" id="addloc-parent">${ManageView.parentOptions(list, null, null)}</select></label>\n    `;
		}
		body += `  </form>\n  <div class="err" role="alert"${error === null ? " hidden" : ""}>${e(error ?? "")}</div>\n  `;
		if (kind === "location") {
			body += `<p class="item-links"><a class="btn btn-sm" href="/labels">${icon("qr")} Print QR labels for all locations</a></p>`;
		}
		body += `  <p class="hint">\u2605 The default ${e(t.one)} is preselected when you add a new item. Tap \u2605 again to clear it.</p>\n\n  `;
		if (list.length === 0) {
			body += `  <div class="empty">${icon(t.icon)}<p>No ${e(t.many)} yet. Add your first one above.</p></div>\n  `;
		} else {
			body += `  <ul class="loclist">\n    `;
			for (const l of list) {
				const id = l.id;
				const n = l.n;
				const d = Math.min(l.depth, MAX_DEPTH);
				body += `    <li class="loc${l.is_default ? " is-default" : ""}${d > 0 ? ` loc-d${d}` : ""}" id="${t.param}-${id}"${kind === "location" ? ` data-depth="${l.depth}"` : ""}>`;
				body += `\n      <div class="loc-main">\n        <form method="post" action="${base}/${id}/default" class="loc-star-form">\n          <input type="hidden" name="csrf" value="${tok}">\n          <input type="hidden" name="on" value="${l.is_default ? "0" : "1"}">\n          <button class="loc-star" aria-label="${l.is_default ? "Unset default" : "Set as default"}" title="${l.is_default ? "Default \u2013 tap to unset" : "Set as default"}">`;
				body += icon("star");
				body += `</button>\n        </form>\n        <a class="loc-name" href="/?${t.param}=${id}">`;
				body += e(l.name);
				if (l.is_default) {
					body += ' <span class="badge">Default</span>';
				}
				body += `</a>\n        `;
				const tot = l.total;
				body += `        <a class="loc-count" href="/?${t.param}=${id}" title="${tot !== n ? e(`${n} here, ${tot - n} in sub-locations`) : ""}">${tot} item${tot === 1 ? "" : "s"}</a>\n      </div>\n      <details class="loc-more">\n        <summary>`;
				body += icon("edit");
				body += ` Edit</summary>\n        <div class="loc-actions">\n          <form method="post" action="${base}/${id}/rename" class="loc-rename">\n            <input type="hidden" name="csrf" value="${tok}">\n            <input type="text" name="name" value="${e(l.name)}" required maxlength="120" autocomplete="off" autocorrect="off" aria-label="Rename ${e(t.one)}">\n            <button class="btn">Rename</button>\n          </form>\n          `;
				if (kind === "location" && list.length > 1) {
					body += `          <form method="post" action="${base}/${id}/parent" class="loc-parent">\n            <input type="hidden" name="csrf" value="${tok}">\n            <select name="parent" aria-label="Put \u201c${e(l.name)}\u201d inside">${ManageView.parentOptions(list, id, l.parent_id)}</select>\n            <button class="btn">Move</button>\n          </form>\n          `;
				}
				body += `          <div class="loc-btns">\n            <form method="post" action="${base}/${id}/default">\n              <input type="hidden" name="csrf" value="${tok}">\n              <input type="hidden" name="on" value="${l.is_default ? "0" : "1"}">\n              <button class="btn">`;
				body += icon("star");
				body += " ";
				body += l.is_default ? "Unset default" : "Set as default";
				body += "</button>\n            </form>\n            ";
				if (kind === "location") {
					body += `<a class="btn" href="/labels?loc=${id}">`;
					body += icon("qr");
					body += " Label</a>";
				}
				body += "            ";
				if (n > 0) {
					body += `            <a class="btn btn-danger" href="${base}/${id}/delete">`;
					body += icon("trash");
					body += " Delete\u2026</a>\n            ";
				} else {
					body += `            <form method="post" action="${base}/${id}/delete" data-confirm="Delete ${e(t.one)} \u201c${e(l.name)}\u201d?">\n              <input type="hidden" name="csrf" value="${tok}">\n              <input type="hidden" name="action" value="unassign">\n              <button class="btn btn-danger">`;
					body += icon("trash");
					body += " Delete</button>\n            </form>\n            ";
				}
				body += "          </div>\n        </div>\n      </details>\n    </li>\n    ";
			}
			body += "  </ul>\n  ";
		}
		body += "  ";
		if (unassigned > 0) {
			body += `  <p class="hint"><a href="/?${t.param}=none">${unassigned} item${unassigned === 1 ? "" : "s"} without a ${e(t.one)} \u2192</a></p>\n  `;
		}
		body += "</main>\n";
		if (toast !== null) {
			body += `<div class="toast" role="status">${e(toast)}</div>`;
		}
		return head + body + pageEnd(this.shell);
	}

	/** `confirmDelete()` `:122-166`: what the delete does to the entry's items and sub-locations. */
	confirmDelete(kind: Kind, entry: ManageEntry, others: readonly TreeRow[]): string {
		const t = kindConfig(kind);
		const head = pageStart(this.shell, `Delete ${entry.name}`, "page-locs");
		const n = entry.n;
		let body =
			'<header class="top top-simple">\n  <div class="bar">\n    <a class="btn btn-ghost btn-round" href="';
		body += t.path;
		body += '" aria-label="Back">';
		body += icon("back");
		body += `</a>\n    <h1 class="title-sm">Delete ${e(t.one)}</h1>\n    <span class="spacer"></span>\n  </div>\n</header>\n<main class="wrap narrow">\n  <h2 class="item-name">\u201c`;
		body += e(entry.name);
		body += `\u201d</h2>\n  <p class="lead">${n} item${n === 1 ? " is" : "s are"} directly in this ${e(t.one)}. What should happen to ${n === 1 ? "it" : "them"}?</p>\n  `;
		if (entry.children !== undefined && entry.children > 0) {
			body += `<p class="hint" id="del-children">Its ${entry.children} sub-location${entry.children === 1 ? "" : "s"} (and everything in ${entry.children === 1 ? "it" : "them"}) move up one level${entry.parent_name !== undefined && entry.parent_name !== "" ? ` into \u201c${e(entry.parent_name)}\u201d` : " to the top level"}.</p>`;
		}
		body += `  <form method="post" action="${t.path}/${entry.id}/delete" class="itemform" id="locdel">\n    <input type="hidden" name="csrf" value="${e(this.shell.csrf)}">\n    `;
		if (others.length > 0) {
			body += `    <label class="opt">\n      <input type="radio" name="action" value="move" checked>\n      <span><strong>Move items to</strong>\n        <select name="target" aria-label="Move to ${e(t.one)}">\n          `;
			for (const o of others) {
				body += `          <option value="${o.id}"${o.is_default ? " selected" : ""}>`;
				body += e(optionLabel(o));
				body += ` (${o.n})</option>\n          `;
			}
			body += "        </select>\n      </span>\n    </label>\n    ";
		}
		body += `    <label class="opt">\n      <input type="radio" name="action" value="unassign"${others.length > 0 ? "" : " checked"}>\n      <span><strong>Leave items without a `;
		body += e(t.one);
		body += "</strong><small>The items are kept; only the ";
		body += e(t.one);
		body += ` is removed.</small></span>\n    </label>\n    <div class="actionbar actionbar-form">\n      <div class="actionbar-in">\n        <a class="btn" href="`;
		body += t.path;
		body += `">Cancel</a>\n        <button class="btn btn-danger-solid">`;
		body += icon("trash");
		body += " Delete</button>\n      </div>\n    </div>\n  </form>\n</main>\n";
		return head + body + pageEnd(this.shell);
	}

	/** `tabs()` `:168-177`: the two Manage tabs, the current one marked. */
	static tabs(kind: Kind): string {
		let out = '<nav class="tabs" aria-label="Manage">';
		for (const k of ["location", "category"] as const) {
			const t = kindConfig(k);
			out += `<a href="${t.path}"${k === kind ? ' class="on" aria-current="page"' : ""}>${icon(t.icon)} ${e(t.Many)}</a>`;
		}
		return `${out}</nav>`;
	}

	/** `parentOptions()` `:185-202`: "Top level" plus every location except `$self` and its subtree. */
	static parentOptions(list: readonly TreeRow[], self: number | null, cur: number | null): string {
		let o = `<option value="">${self === null ? "Top level" : "\u2014 Top level \u2014"}</option>`;
		let skip = -1;
		for (const l of list) {
			if (skip >= 0 && l.depth > skip) {
				continue; // inside $self: not allowed
			}
			skip = -1;
			if (self !== null && l.id === self) {
				skip = l.depth;
				continue;
			}
			o += `<option value="${l.id}"${cur === l.id ? " selected" : ""}>${e(optionLabel(l))}</option>`;
		}
		return o;
	}
}
