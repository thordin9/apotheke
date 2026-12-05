// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `ImportView::home()` `:48-80` and `::map()` `:90-145` (plan §5 Phase 5 S5c-1, D496): the CSV
// import's two screens, ported line for line — including the whitespace PHP's `?>` leaves behind. The
// rule this file is written against, and the one that is easy to get wrong: a `<?php … ?>` line prints
// its INDENT (the spaces before `<?php`) and swallows the newline after `?>`, while everything inside
// an untaken branch — its indentation included — prints nothing at all. So:
//
//   * `  <?php if ($error): ?><div …</div><?php endif; ?>` prints two spaces and NO newline, whether
//     or not the branch is taken (which is why the next line's indent adds to the six before `<form>`
//     in the home page's capture);
//   * `  <?php if (!$guest): ?>` + `  <form …` put EIGHT spaces before `<form>`, not two;
//   * `    <?php endforeach; ?>` prints four spaces per row, which is why every `<li>` after the first
//     in the mapping list is indented ten, not six.
//
// The oracle is `test/fixtures/php-import-web.json`: `import-web.spec.ts` compares these renders with
// v3's bytes, so a changed space run is a red test and not a matter of taste.
//
// The shell is `page.ts`'s, not re-implemented: `pageStart()`/`pageEnd()` and `menu.ts`'s
// `simpleHeader()`, which is `Page::simpleHeader()`. What is here is only the `<main>` of each page.
//
// Three arguments are the caller's because they are facts about the request, not about the view: the
// CSRF token (`Page::csrf()`), the formatted time a history row prints (`ActivityView::time()`, which
// needs the `timezone`/`time_format` settings) and the summary sentences (`Imports::summaryText()`,
// which is the model's). Everything else is computed here.

import { e } from "./escape";
import { icon } from "./icons";
import { type MenuViewer, simpleHeader } from "./menu";
import { type PageSettings, pageEnd, pageStart } from "./page";

/** `ImportView::s()`: a scalar as PHP's `(string)` cast prints it; an array or object prints `''`. */
const s = (value: unknown): string =>
	typeof value === "string"
		? value
		: typeof value === "number" || typeof value === "bigint" || typeof value === "boolean"
			? String(value)
			: "";

/** `mb_strimwidth($s, 0, 40, '…')` for the sample line. PHP measures display width; every sample in
 * the capture is ASCII and shorter than the limit, and the truncation below matches PHP's for ASCII. */
export const trimWidth = (text: string, width = 40): string => {
	const points = [...text];
	return points.length <= width ? text : `${points.slice(0, width - 1).join("")}…`;
};

/** One row of `Imports::recent()` as `home()` prints it. */
export interface RecentImport {
	readonly id: number;
	readonly file_name: string;
	readonly status: string;
	readonly total_rows: number;
	/** `ActivityView::time($r['finished_at'] ?: $r['created_at'])`, formatted by the caller. */
	readonly when: string;
	readonly actor: string;
	/** `Imports::summaryText($result)`, or null when the import has no result yet. */
	readonly summary: string | null;
}

/** What `home()` needs beyond the shell. */
export interface HomeView {
	readonly error: string | null;
	readonly toast: string | null;
	readonly recent: readonly RecentImport[];
	/** A guest's page: no upload form, the reason instead (L-1500). */
	readonly guest: boolean;
	readonly csrf: string;
	/** `CsvCells::MAX_ROWS`, printed with thousands separators by `number_format()`. */
	readonly maxRows: string;
	/** `Imports::GUEST_UPLOAD`, word for word. */
	readonly guestSentence: string;
}

/** `ImportView::home()` `:48-80`: the upload form and the history. */
export const importHome = (settings: PageSettings, viewer: MenuViewer | null, view: HomeView): string => {
	const head =
		pageStart(settings, "Import CSV", "page-import") + simpleHeader(settings, "Import CSV", "/", viewer);
	const tok = e(view.csrf);

	let out =
		'<main class="wrap narrow">\n' +
		'  <p class="hint">Add or update many items at once from a spreadsheet saved as CSV. You choose which column is what, see a\n' +
		'    preview with every problem, and only then import – all in one go, or nothing. A file from <a href="/export.csv">Export CSV</a>\n' +
		"    imports as it is (its <code>id</code> column updates those items).</p>\n" +
		// `  <?php if ($error): ?><div …><?php endif; ?>` — the indent prints, the newline does not.
		`  ${view.error !== null ? `<div class="err" role="alert" id="imp-err">${e(view.error)}</div>` : ""}` +
		`  ${view.guest && view.error === null ? `<p class="hint" id="imp-guest">${e(view.guestSentence)} <a href="/login">Sign in</a></p>` : ""}` +
		"  ";
	if (!view.guest) {
		out +=
			'  <form method="post" action="/import" enctype="multipart/form-data" class="set-card setform" id="imp-upload">\n' +
			`    <input type="hidden" name="csrf" value="${tok}">\n` +
			`    <label class="field"><span>CSV file <em>max. 5 MB, ${e(view.maxRows)} rows; comma, semicolon or tab</em></span>\n` +
			'      <input type="file" name="csv" id="imp-file" accept=".csv,text/csv,text/plain,.tsv" required></label>\n' +
			`    <button class="btn btn-primary btn-wide" id="imp-go">${icon("download")} Upload and map columns</button>\n` +
			"  </form>\n" +
			// The `<?php endif; ?>` of the form's branch: its indent prints whether or not the branch
			// was taken, and it is the FOURTH pair of spaces before `<form>`.
			"  ";
	}
	out += "  ";
	if (view.recent.length > 0) {
		out +=
			'  <section class="set-card" id="imp-history"><h2 class="set-h">Recent imports</h2><ul class="imp-hist">\n';
		for (const r of view.recent) {
			const name = e(s(r.file_name));
			out +=
				"    " +
				`    <li>${r.status !== "done" ? `<a href="/import/${r.id}">${name}</a>` : `<b>${name}</b>`}` +
				`      <small>${e(r.when)}${r.actor !== "" ? ` · ${e(r.actor)}` : ""} · ${
					r.summary !== null ? e(r.summary) : `not imported yet (${r.total_rows} rows)`
				}</small></li>\n`;
		}
		// The last row's `</li>` ends its line; `<?php endforeach; ?>` prints four spaces and the
		// section's closing line two, so `</ul></section>` sits at six.
		out += "      </ul></section>\n" + "  ";
	}
	return (
		head +
		out +
		"</main>\n" +
		(view.toast !== null ? `<div class="toast" role="status">${e(view.toast)}</div>` : "") +
		pageEnd(settings)
	);
};

/** What `map()` needs beyond the shell. */
export interface MapView {
	readonly id: number;
	readonly file_name: string;
	readonly header: readonly string[];
	readonly rows: readonly (readonly string[])[];
	/** Column index => field key (`''` = ignore), as stored or as posted. */
	readonly mapping: readonly string[];
	readonly options: { readonly create: boolean; readonly skip_errors: boolean };
	/** The dry run, or null before one has been asked for. */
	readonly preview: {
		readonly rows: readonly {
			readonly line: number;
			readonly state: string;
			readonly name: string;
			readonly error: string;
		}[];
		readonly created: number;
		readonly updated: number;
		readonly unchanged: number;
		readonly errors: number;
		readonly made: {
			readonly location: readonly string[];
			readonly category: readonly string[];
			readonly tag: readonly string[];
		};
	} | null;
	readonly error: string | null;
	readonly csrf: string;
	readonly fields: ReadonlyArray<readonly [string, string, readonly string[]]>;
	readonly previewRows: number;
}

/** `ImportView::map()` `:90-145`: the mapping form, the dry run's tables and the Commit button. */
export const importMap = (settings: PageSettings, viewer: MenuViewer | null, view: MapView): string => {
	const head =
		pageStart(settings, `Import ${view.file_name}`, "page-import") +
		simpleHeader(settings, "Import CSV", "/import", viewer);
	const tok = e(view.csrf);
	const map = view.mapping;
	const opt = view.options;

	let out =
		'<main class="wrap narrow">\n' +
		`  <p class="hint"><b>${e(view.file_name)}</b> · ${view.rows.length} ${view.rows.length === 1 ? "row" : "rows"}, ${view.header.length} columns. Pick what each column holds; columns set to “Ignore” are skipped.</p>\n` +
		`  ${view.error !== null ? `<div class="err" role="alert" id="imp-err">${e(view.error)}</div>` : ""}` +
		`  <form method="post" action="/import/${view.id}/preview" class="setform" id="imp-map">\n` +
		`    <input type="hidden" name="csrf" value="${tok}">\n` +
		'    <ol class="imp-cols" id="imp-cols">\n' +
		"    ";
	for (const [i, hd] of view.header.entries()) {
		const samples = view.rows
			.slice(0, 20)
			.map((r) => (r[i] ?? "").trim())
			.filter((v) => v !== "")
			.slice(0, 2);
		const sel = s(map[i] ?? "");
		let select = `<select name="col[${i}]" id="imp-col-${i}"${sel === "" ? ' class="imp-ignored"' : ""}>`;
		select += `\n            <option value="">Ignore</option>\n            `;
		for (const [k, label] of view.fields) {
			select += `<option value="${e(k)}"${sel === k ? " selected" : ""}>${e(label)}</option>`;
		}
		select += "          </select></label>";
		out += `      <li class="imp-col">
        <label class="field"><span class="imp-head"><b>${e(hd !== "" ? hd : `Column ${i + 1}`)}</b>${
					samples.length > 0 ? `<small>e.g. ${e(samples.map((v) => trimWidth(v)).join(" · "))}</small>` : ""
				}</span>
          ${select}
      </li>
    `;
	}
	out +=
		"    </ol>\n" +
		`    <label class="check"><input type="checkbox" name="create" value="1" id="imp-create"${opt.create ? " checked" : ""}><span>Create missing locations, categories and tags<small>Off: rows naming one that doesn’t exist are errors.</small></span></label>\n` +
		`    <label class="check"><input type="checkbox" name="skip_errors" value="1" id="imp-skip"${opt.skip_errors ? " checked" : ""}><span>Skip rows with errors<small>Off: nothing is imported while any row has an error.</small></span></label>\n` +
		`    <button class="btn btn-wide" id="imp-preview">${icon("search")} Preview (dry run)</button>\n` +
		"  </form>\n" +
		"  ";
	if (view.preview !== null) {
		const p = view.preview;
		const ok = p.errors === 0 || opt.skip_errors;
		const n = p.created + p.updated;
		// `  <?php if ($preview !== null): …?>` then `  <section …>`: four spaces, no newline.
		out += '  <section class="set-card imp-preview" id="imp-result" aria-live="polite">\n';
		out += '    <h2 class="set-h">Preview</h2>\n';
		out +=
			'    <p class="imp-sum" id="imp-sum">' +
			`<span class="imp-n imp-new"><b>${p.created}</b> new</span>` +
			`<span class="imp-n imp-upd"><b>${p.updated}</b> updated</span>` +
			(p.unchanged !== 0 ? `<span class="imp-n imp-same"><b>${p.unchanged}</b> unchanged</span>` : "") +
			`<span class="imp-n imp-bad"><b>${p.errors}</b> ${p.errors === 1 ? "error" : "errors"}</span></p>\n`;
		const made = Object.entries(p.made).filter(([, list]) => list.length > 0);
		// `    <?php $made = array_filter(…); if ($made): ?><p …></p><?php endif; ?>` — the indent
		// prints, the newline does not.
		out +=
			"    " +
			(made.length > 0
				? `<p class="hint" id="imp-made">Will create ${e(
						made
							.map(([k, list]) => `${k === "category" ? "categories" : `${k}s`}: ${list.join(", ")}`)
							.join("; "),
					)}.</p>`
				: "");
		const bad = p.rows.filter((r) => r.state === "error");
		// `    <?php $bad = …; if ($bad): ?>` then the list line (its own indent, newline eaten), the
		// "… and N more" line and `</ul>` on the same line as `<?php endif; ?>`.
		out += "    ";
		if (bad.length > 0) {
			out += '    <ul class="imp-errors" id="imp-errors">';
			for (const r of bad.slice(0, 100)) {
				out += `<li><b>Row ${r.line}</b>${r.name !== "" ? ` “${e(r.name)}”` : ""}: ${e(r.error)}</li>`;
			}
			out += "      ";
			if (bad.length > 100) {
				out += `<li>… and ${bad.length - 100} more</li>`;
			}
			// The `<?php endif; ?>` line's indent is INSIDE the branch: an untaken `if` skips it.
			out += "</ul>\n" + "    ";
		}
		const states: Readonly<Record<string, string>> = {
			new: "New",
			update: "Update",
			same: "Unchanged",
			error: "Error",
		};
		// `<?php foreach (…): ?>` on the `<ol>` line prints nothing and eats the newline, so the first
		// row follows the `<ol>` directly; each later one is indented by the `endforeach` line's four
		// spaces plus the row's six.
		const listed = p.rows
			.slice(0, view.previewRows)
			.map(
				(r) =>
					`<li class="imp-row imp-${e(r.state)}"><span class="imp-line">${r.line}</span><span class="imp-name">${e(r.name !== "" ? r.name : "—")}</span><span class="imp-state">${states[r.state] ?? ""}</span></li>`,
			);
		out +=
			'    <ol class="imp-rows" id="imp-rows">' +
			(listed.length > 0 ? `      ${listed.join("\n          ")}` : "") +
			"\n    </ol>\n";
		// `    <?php if (… > PREVIEW_ROWS): ?><p …></p><?php endif; ?>` and then four more spaces.
		out +=
			"    " +
			(p.rows.length > view.previewRows
				? `<p class="hint">First ${view.previewRows} of ${p.rows.length} rows shown.</p>`
				: "");
		out += `    <form method="post" action="/import/${view.id}/commit" id="imp-commit-form">\n`;
		out += `      <input type="hidden" name="csrf" value="${tok}">\n`;
		out += "      ";
		for (const [i, k] of map.entries()) {
			out += `<input type="hidden" name="col[${i}]" value="${e(s(k))}">`;
		}
		out += "      " + (opt.create ? '<input type="hidden" name="create" value="1">' : "");
		out += "      " + (opt.skip_errors ? '<input type="hidden" name="skip_errors" value="1">' : "");
		out +=
			`      <button class="btn btn-primary btn-wide" id="imp-commit"${ok && n + p.unchanged > 0 ? "" : " disabled"}>${icon("check")} Import ${n} ${n === 1 ? "item" : "items"}</button>\n` +
			"    </form>\n";
		out +=
			"    " +
			(ok
				? ""
				: '<p class="hint" id="imp-blocked">Fix the errors in the file and upload it again, or tick “Skip rows with errors” and preview again.</p>') +
			"  </section>\n" +
			"  ";
	}
	return head + out + "</main>\n" + pageEnd(settings);
};
