// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The settings section page (plan §5 Phase 2 S2.1d-b), a port of
// `modules/ControlPanel/Views/ControlPanelView.php`'s `section()` `:61-104`, `field()` `:107-152` and
// `data()` `:216-228`. One section — `data` — is what this slice proves: `test/fixtures/php-html.json`
// holds v3's own `GET /settings/data` (captured by `v4/scripts/gen-html-fixtures.sh` from the real app,
// signed in as the admin) and `test/html/settings-data.spec.ts` compares this file's document with it
// byte for byte.
//
// Byte identity, again, is the point: `?>` swallows the newline that follows it, so the indentation of
// a PHP line whose block prints nothing still lands in the output. The runs that look accidental below
// are that artifact, computed the way PHP computes them — the capture is what says so.
//
// What is NOT ported, and cannot render a wrong page silently: `autofill`'s extra (`AutofillView`'s
// choice fields and token card) — `sectionPage` refuses that section by name until its own slice ports
// the view — and `security`, which is `SecurityView`'s page rather than this one's.
//
// `system`'s card arrived in S2.1d-e-d (D387) and is drawn by `systemCard()` below: v3's `set-card`
// and `systable` with the rows that describe a Worker, the search engine, and a page that has no
// form at all because `sectionKeys('system')` is empty.
//
// `appearance`'s two parts arrived in S2.1d-e-b (D364), and both are here: `appearanceExtra()`
// `:177-190`, the logo card the section prints *before* its form (`:74`), and `accentPreview()`
// `:155-174`, printed immediately after the accent field (`:84`) — the one field in v3 whose line
// carries a second emission. Their bytes are pinned by `settingsAppearance` in `php-html.json`, the
// sixteenth page the capture script took.
//
// The `field()` arms are all here because the page's form is one function in v3 and half a form is not
// a page. The capture proves the `bool` arm (`import_create_missing` is the `data` section's only
// key); the other six are transcription, named as unproven where they stand.

import { PRESETS, variants, warnings } from "../brand/accent";
import { SECTIONS } from "../settings/definitions";
import { e } from "./escape";
import { icon } from "./icons";
import { type MenuViewer, simpleHeader } from "./menu";
import { type PageSettings, pageEnd, pageStart } from "./page";

/** `SettingsSchema`'s fourteen type names (`definitions.ts`), as the view switches on them. */
export type SettingType =
	| "string"
	| "int"
	| "bool"
	| "enum"
	| "color"
	| "timezone"
	| "url"
	| "tags"
	| "secret"
	| "internal"
	| "role"
	| "af_model"
	| "af_size"
	| "af_bytes";

/** The per-type options bag `SettingsSchema`'s definitions carry (`DefinitionOptions`). */
export interface SettingOptions {
	readonly min?: number;
	readonly max?: number;
	readonly nullable?: boolean;
	readonly required?: boolean;
	readonly options?: Readonly<Record<string, string>>;
	readonly placeholder?: string;
}

/**
 * One row of the form: v3's `['key'=>…, 'label'=>…, 'type'=>…, 'default'=>…, 'help'=>…,
 * 'options'=>…, 'value'=>…]`, built by `sectionPage` from the schema and the stored values.
 */
export interface SettingField {
	readonly key: string;
	readonly label: string;
	readonly type: SettingType;
	/** `SettingsSchema::default()`: the value `Default:` prints, not necessarily the stored one. */
	readonly def: unknown;
	readonly help: string;
	readonly options: SettingOptions;
	readonly value: unknown;
}

/**
 * PHP's truthiness for a field's value, which is what `($value ? ' checked' : '')` asks: `''`, `'0'`,
 * `0`, `null`, `false` and an empty array are false, and a non-empty string is true. JS differs on
 * exactly one of those — the string `'0'` is truthy — and that is the one a refused save sends back,
 * because an unchecked switch posts its hidden `0`.
 */
const phpTruthy = (value: unknown): boolean =>
	!(value === null || value === undefined || value === false || value === 0 || value === "" || value === "0");

/** `ControlPanelView::str()`: an array reads as `Array`, a scalar as PHP casts it, anything else empty. */
export const phpStr = (value: unknown): string => {
	if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
		return "Array";
	}
	if (value === null || value === undefined) {
		return "";
	}
	if (typeof value === "boolean") {
		// `(string)true` is `"1"` and `(string)false` is `""` — not JS's `"true"`/`"false"`.
		return value ? "1" : "";
	}
	return String(value);
};

/** The section's own parts, as `section()` receives them: `['label', 'desc']` from `SECTIONS`. */
export interface SectionText {
	readonly label: string;
	readonly desc: string;
}

/** What the section page renders. Only what `data` needs is required; the rest are the other sections'. */
export interface SettingsSectionView {
	readonly section: string;
	readonly text: SectionText;
	readonly fields: readonly SettingField[];
	/** `$errors` by key; `'_'` is the general sentence appended to the box. */
	readonly errors: Readonly<Record<string, string>>;
	readonly toast: string | null;
	readonly notes: readonly string[];
	/** `DateTimeZone::listIdentifiers()`, for the `timezone` select — injected, never read here. */
	readonly timezones: readonly string[];
	/** `public_url('')`: the configured address, or the one the request came in on (`url`'s placeholder). */
	readonly publicBase: string;
	/**
	 * The section's own parts, `ControlPanelView::section()`'s `$extra` (`:49-79` of
	 * `ControlPanelPages.php` fills it). `appearance` is the one that prints a part this view has to
	 * draw: `logo` (`SettingsService::get('logo')`) and `logoUrl` (`Branding::logoUrl()`), already
	 * resolved by the caller because that derivation is the brand store's and it is asynchronous.
	 */
	readonly extra?: SectionExtra;
}

/** One kind's default entry, as `ControlPanelPages.php:58-65` builds it for `itemDefaults()`. */
export interface ItemDefaultKind {
	readonly kind: string;
	readonly One: string;
	readonly Many: string;
	/** `defaultId($kind)`: `null` when nothing is the default. */
	readonly current: number | null;
	/** `[id, text]` per row of `all($kind)`, in the order the repository answered — `path` for a location. */
	readonly options: readonly (readonly [number, string])[];
}

/**
 * One row of the system card, as `SystemInfo::rows()` returns `[label, value, source]` — value and
 * source are plain text, escaped when printed (`ControlPanelView::system()` `:241`).
 */
export interface SystemRow {
	readonly label: string;
	readonly value: string;
	/** The `<small>` after the value: where the value comes from. */
	readonly source: string;
}

/** `$extra`'s system keys (`ControlPanelPages.php:67-72`), with D387's row set. */
export interface SystemInfo {
	readonly engine?: string;
	/** `$extra['version']`: `Version::current()`, baked (`platform/version.ts`). */
	readonly version: string;
	/** `$extra['system']`: the rows between `Version` and `Database schema`, in v3's order. */
	readonly rows: readonly SystemRow[];
	/** `$extra['schema']`: the last applied migration's version, or `''` when none is applied. */
	readonly schema: string;
	/** `$extra['migrations']`: how many rows `schema_migrations` holds. */
	readonly migrations: number;
}

/**
 * `$extra` as the sections fill it: `appearance`'s logo, `items`' two default-entry lists, and
 * `system`'s facts (`ControlPanelPages.php:67-72`, D387).
 */
export interface SectionExtra {
	readonly logo?: string;
	readonly logoUrl?: string;
	readonly items?: readonly ItemDefaultKind[];
	readonly system?: SystemInfo;
}

/**
 * `ControlPanelView::accentPreview()` `:155-174`: the ten preset swatches, the two contrast panes and
 * the warning list, printed straight after the accent field (`:84`).
 *
 * `sw-<n>` is the preset's index, and the `.on` class is `strcasecmp($c, $hex) === 0` — case
 * insensitive, because a stored `#FFE600` and a preset `#ffe600` are the same colour to a user and
 * v3 treats them as the same swatch. The ratios are `number_format($v[$m]['contrast'], 2)`; both are
 * already rounded to two decimals by `variants()`. The warning list is `hidden` when empty and
 * carries no whitespace inside it when it prints nothing.
 */
const accentPreview = (hex: string): string => {
	const v = variants(hex);
	let presets = "";
	for (const [i, [colour, name]] of PRESETS.entries()) {
		const on = colour.toLowerCase() === hex.toLowerCase() ? " on" : "";
		presets += `<button type="button" class="preset sw-${i}${on}" data-accent="${e(colour)}" aria-label="${e(name)}" title="${e(name)}"></button>`;
	}
	const pane = (mode: "light" | "dark", title: string): string =>
		`<div class="pv pv-${mode}" id="pv-${mode}"><b class="pv-title">${title}</b>` +
		'<span class="pv-btn">Save</span> <span class="pv-link">Link text</span> <span class="pv-chip">Chip</span>' +
		`<span class="pv-ratio" data-mode="${mode}">${v[mode].contrast.toFixed(2)}:1 ${v[mode].contrast >= 4.5 ? "✓ AA" : "✗"}</span></div>`;
	let warn = "";
	for (const sentence of warnings(hex)) {
		warn += `<li>${e(sentence)}</li>`;
	}
	return (
		`<div class="presets" role="group" aria-label="Preset colours">${presets}</div>` +
		`<div class="accent-preview" id="accent-preview" aria-live="polite">${pane("light", "Light")}${pane("dark", "Dark")}</div>` +
		`<ul class="accent-warn" id="accent-warn"${warn === "" ? " hidden" : ""}>${warn}</ul>`
	);
};

/**
 * `ControlPanelView::appearanceExtra()` `:177-190`: the logo card — the current logo, the upload form
 * and the sentence that says what happened to it, then the "Use the default Apotheke logo" form.
 *
 * That last form prints only when the setting names a logo (`$custom !== ''`), and it is keyed on the
 * *setting*, not on the store: an install whose `logo` row says `png` but whose file is gone still
 * offers the reset. No capture can reach that branch while `POST /settings/logo` answers 501, so the
 * absence is what `settingsAppearance` pins and the branch is asserted below from this line rather
 * than from a page the script cannot take.
 */
const appearanceExtra = (tok: string, custom: string, logoUrl: string): string => {
	const described =
		custom === ""
			? "The default Apotheke logo."
			: custom === "svg"
				? "Your SVG logo (also used as the favicon)."
				: "Your logo; favicon and app icons were generated from it.";
	let out =
		'<section class="set-card" id="logo-card"><h2 class="set-h">Logo</h2>' +
		`<div class="logo-now"><img src="${e(logoUrl)}" width="64" height="64" alt="Current logo" id="logo-current"><span>${described}</span></div>` +
		'<form method="post" action="/settings/logo" enctype="multipart/form-data" class="logo-form" id="logo-form">' +
		`<input type="hidden" name="csrf" value="${tok}">` +
		'<label class="field"><span>Upload a logo <em>SVG, PNG, JPEG or WebP · max 2 MB · square works best</em></span>' +
		'<input type="file" name="logo" id="logo-file" accept=".svg,image/svg+xml,image/png,image/jpeg,image/webp" required></label>' +
		`<button class="btn btn-primary btn-wide" id="logo-upload">${icon("image")} Upload logo</button></form>`;
	if (custom !== "") {
		out +=
			'<form method="post" action="/settings/logo/reset" data-confirm="Go back to the default Apotheke logo?">' +
			`<input type="hidden" name="csrf" value="${tok}">` +
			`<button class="btn btn-wide" id="logo-reset">${icon("undo")} Use the default Apotheke logo</button></form>`;
	}
	return (
		out +
		'<p class="hint">SVG files are cleaned (scripts, links and external references are removed). For PNG, JPEG and WebP the favicon, the iPhone home-screen icon and the app icons are generated automatically; an SVG logo is used for the header and the favicon while the PNG app icons stay the default ones.</p></section>'
	);
};

/**
 * `ControlPanelView::data()` `:216-228`: the two cards the `data` section prints above its form. The
 * whitespace is literal; every icon is `Icons::svg()`'s.
 */
const data = (tok: string): string =>
	'<section class="set-card"><h2 class="set-h">Your catalogue</h2><div class="set-links">' +
	`<a class="btn btn-wide" href="/backup" id="d-backup">${icon("archive")} Backup &amp; restore</a>` +
	`<a class="btn btn-wide" href="/export.csv" id="d-csv">${icon("download")} Export CSV</a>` +
	`<a class="btn btn-wide" href="/import" id="d-import">${icon("archive")} Import CSV…</a></div></section>` +
	'<section class="set-card"><h2 class="set-h">Settings file</h2>' +
	'<p class="hint">Download every setting as JSON (the password and the logo are not included), or load such a file. Invalid values in the file are skipped and listed.</p>' +
	`<a class="btn btn-wide" href="/settings/export.json" id="d-export" download>${icon("download")} Export settings (JSON)</a>` +
	`<form method="post" action="/settings/import" enctype="multipart/form-data" class="setform" id="import-form"><input type="hidden" name="csrf" value="${tok}">` +
	'<label class="field"><span>Import settings</span><input type="file" name="file" id="import-file" accept="application/json,.json" required></label>' +
	`<button class="btn btn-primary btn-wide" id="import-go">${icon("undo")} Import settings</button></form></section>`;

/**
 * `ControlPanelView::itemDefaults()` `:200-213`: the default location and default category selects.
 *
 * Printed INSIDE the section's save form (`:86`), between the fields and `.set-actions` — v3 puts it
 * there, and a card outside the form is a different page (D374). `None` is always the first option and
 * its value is empty, which is what makes "clear the default" reachable by the same POST that saves
 * the six settings; `selected` compares integers, because the option's value is the id and the
 * repository answers a number.
 */
const itemDefaults = (kinds: readonly ItemDefaultKind[]): string => {
	let out = "";
	for (const kind of kinds) {
		let opts = '<option value="">None</option>';
		for (const [id, text] of kind.options) {
			opts += `<option value="${id}"${id === kind.current ? " selected" : ""}>${e(text)}</option>`;
		}
		out +=
			`<div class="field set-field"><label class="field-l" for="s-default_${kind.kind}">${e(kind.One)}</label>` +
			`<select name="default_${kind.kind}" id="s-default_${kind.kind}">${opts}</select>` +
			`<div class="field-desc"><small class="field-help">Pre-selected for new items (same as ★ on the ${e(kind.Many)} page).</small></div></div>`;
	}

	return out;
};

/**
 * `ControlPanelView::system()` `:235-253`, redesigned per D387: the same card and the same table, with
 * the rows that describe a runtime v4 does not have replaced or dropped, and the current search engine.
 *
 * The rewritten paragraphs say what is true on Workers: there is no `config.php` to edit and no
 * restart, so an operator sets vars and secrets and deploys again; and the other sections' values were
 * copied out of them when the database was created or upgraded. v3's `docs/configuration.md` reference
 * is dropped rather than repointed — the page that documents these vars for a Worker is P6's
 * `docs/self-host-workerd.md`, and until it exists a link would be a promise the tree cannot keep.
 *
 * `Version` and `Database schema` are printed here and not in the row list because they are not
 * `[label, value, source]` triples: the first carries a literal link in its `<small>`, the second a
 * count. Both are v3's own shapes (`:248`, `:250`).
 */
const systemCard = (info: SystemInfo): string => {
	let rows = "";
	for (const row of info.rows) {
		rows += `<tr><th scope="row">${e(row.label)}</th><td><code>${e(row.value)}</code><small>${e(row.source)}</small></td></tr>`;
	}
	return (
		'<section class="set-card"><p class="hint">These values are needed before the database can be opened, so they cannot be stored in it. ' +
		"Set them as the Worker's variables and secrets and deploy again.</p>" +
		'<table class="systable" id="systable"><tbody>' +
		`<tr><th scope="row">Version</th><td><code id="app-version">${e(info.version)}</code><small>VERSION · <a href="https://github.com/thordin9/apotheke/releases">release notes</a></small></td></tr>` +
		rows +
		(info.engine
			? `<tr><th scope="row">Search engine</th><td><code id="search-engine">${e(info.engine)}</code></td></tr>`
			: "") +
		`<tr><th scope="row">Database schema</th><td><code>${e(info.schema)}</code><small>${info.migrations} migrations applied</small></td></tr>` +
		"</tbody></table>" +
		'<p class="hint">All other options (everything in the other sections) were copied from them when this database was created or upgraded, and are edited here from then on.</p></section>'
	);
};

/**
 * `ControlPanelView::field()` `:107-152`: one field of the section form.
 *
 * The `bool` arm is the one the `data` section renders and the one the capture pins. The other six are
 * this file's transcription of the same function and are not exercised by the fixture until the
 * sections that print them arrive (`appearance`, `locale`, `general`, …).
 */
export const field = (
	f: SettingField,
	error: string | null,
	timezones: readonly string[],
	publicBase: string,
): string => {
	const id = `s-${f.key}`;
	const err = error === null ? "" : `<p class="field-err" id="${id}-err">${e(error)}</p>`;
	const help = f.help !== "" ? `<small class="field-help">${e(f.help)}</small>` : "";
	const options: Readonly<Record<string, string>> = f.options.options ?? {};
	const defText = ((): string => {
		if (f.type === "bool") {
			return f.def ? "on" : "off";
		}
		if (f.type === "enum") {
			const key = phpStr(f.def);
			return options[key] ?? phpStr(f.def);
		}
		const text = phpStr(f.def);
		return text === "" ? "empty" : text;
	})();
	const desc = `${help}<small class="field-def">Default: ${e(defText)}</small>`;
	const aria = ` aria-describedby="${id}-d"${error === null ? "" : ' aria-invalid="true"'}`;
	const wrapD = `<div class="field-desc" id="${id}-d">${desc}</div>`;
	const cls = `field set-field${error === null ? "" : " has-err"}`;
	const value = f.value;

	switch (f.type) {
		case "bool":
			return (
				`<div class="${cls} set-bool"><label class="switch" for="${id}"><input type="hidden" name="${f.key}" value="0">` +
				`<input type="checkbox" role="switch" name="${f.key}" id="${id}" value="1"${phpTruthy(value) ? " checked" : ""}${aria}>` +
				`<span class="switch-ui" aria-hidden="true"></span><span class="switch-label">${e(f.label)}</span></label>${wrapD}${err}</div>`
			);
		case "enum":
		case "timezone": {
			const opts: Readonly<Record<string, string>> =
				f.type === "enum" ? options : Object.fromEntries(timezones.map((zone) => [zone, zone]));
			let sel = "";
			for (const [key, label] of Object.entries(opts)) {
				sel += `<option value="${e(key)}"${key === phpStr(value) ? " selected" : ""}>${e(phpStr(label))}</option>`;
			}
			return `<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><select name="${f.key}" id="${id}"${aria}>${sel}</select>${wrapD}${err}</div>`;
		}
		case "int":
			return (
				`<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><input type="number" name="${f.key}" id="${id}" value="${e(value === null ? "" : phpStr(value))}` +
				`" min="${phpStr(f.options.min ?? "")}" max="${phpStr(f.options.max ?? "")}" step="1" inputmode="numeric"${f.options.nullable ? ' placeholder="empty"' : " required"}${aria}>${wrapD}${err}</div>`
			);
		case "color":
			return (
				`<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><div class="colorrow"><input type="color" id="${id}-pick" value="${e(phpStr(value).toLowerCase())}" aria-label="${e(f.label)} picker" data-color-for="#${id}">` +
				`<input type="text" name="${f.key}" id="${id}" value="${e(phpStr(value))}" maxlength="7" pattern="#?[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?" autocomplete="off" spellcheck="false"${aria}></div>${wrapD}${err}</div>`
			);
		case "url":
			return `<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><input type="url" name="${f.key}" id="${id}" value="${e(phpStr(value))}" maxlength="200" placeholder="${e(phpStr(f.options.placeholder ?? publicBase))}" autocomplete="off"${aria}>${wrapD}${err}</div>`;
		case "af_bytes":
			return `<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><input type="text" name="${f.key}" id="${id}" value="${e(phpStr(value))}" maxlength="10" spellcheck="false" autocomplete="off" placeholder="auto"${aria}>${wrapD}${err}</div>`;
		default:
			return `<div class="${cls}"><label class="field-l" for="${id}">${e(f.label)}</label><input type="text" name="${f.key}" id="${id}" value="${e(phpStr(value))}" maxlength="${f.options.max ?? 200}"${f.options.required ? " required" : ""} autocomplete="off"${aria}>${wrapD}${err}</div>`;
	}
};

/**
 * The sections this view cannot draw yet: `autofill` (`AutofillView`'s choice fields and token card)
 * adds a part `sectionPage` does not build, and `security` is `SecurityView`'s page in v3, not this
 * one's. Refusing them is the difference between an unfinished port and a page that silently differs
 * from v3's. `appearance` left this list in S2.1d-e-b, `items` in e-c and `system` in e-d, each when
 * its card was drawn here.
 */
const UNPORTED_SECTIONS: readonly string[] = ["autofill", "security"];

/** `ControlPanelView::section()` `:61-104`: the whole document. */
export const settingsSectionPage = (
	settings: PageSettings,
	viewer: MenuViewer | null,
	view: SettingsSectionView,
): string => {
	const { section, text } = view;
	const head =
		pageStart(settings, `${text.label} · Settings`, "page-settings") +
		simpleHeader(settings, text.label, "/settings", viewer);
	const tok = e(settings.csrf);

	let out = head + `<main class="wrap narrow set-${section}">\n` + `  <p class="hint">${e(text.desc)}</p>\n`;

	// `:71`: `  <?php if ($errors): ?><div …><?php endif; ?>` — and `?>` eats the newline, so only the
	// line's own two spaces survive when there is no error.
	out += "  ";
	const errorCount = Object.keys(view.errors).length;
	if (errorCount > 0) {
		const count = errorCount;
		const general = view.errors._ === undefined ? "" : ` ${e(view.errors._)}`;
		out += `<div class="err" role="alert" id="set-errors">Please check the highlighted ${count === 1 ? "field" : "fields"}.${general}</div>`;
	}

	// `:72`: the notes, one box each.
	out += "  ";
	for (const note of view.notes) {
		out += `<p class="warnbox" role="status">${icon("alert")} <span>${e(note)}</span></p>`;
	}

	// `:73` is a blank line, and `:74-77` are four lines whose blocks print nothing for `data` bar one:
	// the appearance, comment and data lines' two spaces each, then the system line's.
	out += "\n";
	// `:74` is the appearance line: its own two spaces, then the card. `?>` eats the newline, so the
	// next line's two spaces follow the card's last byte with nothing between them.
	if (section === "appearance") {
		out += `  ${appearanceExtra(tok, view.extra?.logo ?? "", view.extra?.logoUrl ?? "")}`;
	} else {
		out += "  ";
	}
	out += "  ";
	out += "  ";
	if (UNPORTED_SECTIONS.includes(section)) {
		// Named rather than stubbed: the extras are their own slices, and a page missing its logo card,
		// its default-taxonomy card or its AI autofill cards would be a different page, not a partial
		// one. `security` is not this view's at all — v3 draws it from `SecurityView` (`html/security-view.ts`).
		throw new Error(`the ${section} section is not ported here yet (S2.1d-e ports the extras)`);
	}
	if (section === "data") {
		out += data(tok);
	}
	// `:77`: the line's own two spaces, then `SystemInfo`'s card. `system` has no fields
	// (`sectionKeys('system')` is empty), so this is the whole page below its blurb — and the form
	// block below prints nothing, which is what makes a page with a toast and no form (D387).
	out += "  ";
	if (section === "system") {
		out += systemCard(view.extra?.system ?? { version: "", rows: [], schema: "", migrations: 0 });
	}
	out += "\n";

	// `:79`: `  <?php if ($fields): ?>` — the line's own two spaces, then the form's.
	out += "  ";
	if (view.fields.length > 0) {
		out +=
			`  <form method="post" action="/settings/${section}" class="setform" id="setform" novalidate>\n` +
			`    <input type="hidden" name="csrf" value="${tok}">\n` +
			"    ";
		// `:82-85`, per iteration: the line's six spaces, the field, then the accent line's six and
		// the `endforeach` line's four (both `?>` eat their newline, so nothing else is emitted).
		for (const f of view.fields) {
			out += "      ";
			out += field(f, view.errors[f.key] ?? null, view.timezones, view.publicBase);
			// `:84`: the one field whose line emits a second thing — the accent's preview, six spaces in.
			out += "      ";
			if (f.key === "accent") {
				out += accentPreview(phpStr(f.value));
			}
			out += "    ";
		}
		// `:86`: the line's own four spaces print whether or not the card does, `?>` eats the newline,
		// and `:87`'s four spaces follow — so the card sits between the fields and `.set-actions`.
		out += "    ";
		if (section === "items") {
			out += itemDefaults(view.extra?.items ?? []);
		}
		out +=
			`    <div class="set-actions"><button class="btn btn-primary btn-wide" id="set-save">${icon("check")} Save</button></div>\n` +
			"    " +
			"  </form>\n" +
			"  " +
			`  <form method="post" action="/settings/${section}/reset" class="set-reset" data-confirm="Reset “${e(text.label)}” to the defaults from config.php?">\n` +
			`    <input type="hidden" name="csrf" value="${tok}">\n` +
			`    <button class="btn btn-wide" id="set-reset">${icon("undo")} Reset this section to defaults</button>\n` +
			"  </form>\n" +
			// `:95`'s own two spaces, INSIDE the `if` — so a section with no fields (`system`) skips
			// them and its body ends with `:79`'s two spaces in front of `</main>`.
			"  ";
	}
	out += "</main>\n";

	if (view.toast !== null) {
		out += `<div class="toast" role="status">${e(view.toast)}</div>`;
	}
	return out + pageEnd(settings);
};

/**
 * `ControlPanelView::home()` `:30-47`: the settings index, `index()` `:31-34` rendering `home(null)`.
 *
 * A port of the whole method, with the `?>`-eats-the-newline artifact computed the way PHP computes it
 * (see the file header): the `?>` ending v3's `:34` swallows the newline after it, and the one closing
 * `:39`'s `foreach` and the one closing `:41`'s `endforeach` each do the same, so the loop's four
 * leading spaces and four trailing ones land in the output and every link after the first is indented
 * by eight. The capture is what says so; this comment only says why the runs look accidental.
 *
 * `home(null)` is why there is no toast line here: `index()` `:31-34` passes `null`, so v3's
 * `:44` `if ($toast !== null)` can never print on this page, and a `?done=` value cannot reach it.
 * The page prints the session's token in its meta tag and in the menu's sign-out form, which is why
 * the handler asks for one before rendering.
 */
export const settingsHomePage = (settings: PageSettings, viewer: MenuViewer | null): string => {
	let out = pageStart(settings, "Settings", "page-settings");
	out += simpleHeader(settings, "Settings", "/", viewer);
	// `:35`: the `?>` on `:34` ate its newline, so the body starts with this line.
	out += '<main class="wrap narrow">\n';
	// `:36-37`: the hint keeps its own newline and the four-space indent of the second line.
	out +=
		'  <p class="hint">Everything here is stored in the database and applies right away. Database and storage paths come from\n' +
		'    <code>config.php</code> or environment variables and are shown read-only under <a href="/settings/system">System</a>.</p>\n';
	// `:38`.
	out += '  <nav class="setlist" id="setlist" aria-label="Settings sections">\n';
	// `:39-41`: `:39`'s own four spaces print once before the loop, the body is `:40` plus the four
	// spaces before `endforeach`, and both `?>` eat their newline — so every link is indented eight,
	// and the four spaces the last iteration leaves in front of `</nav>` make that line six.
	out += "    ";
	for (const [key, label, blurb, ic] of SECTIONS) {
		out += `    <a class="setlink" href="/settings/${key}" id="sl-${key}">${icon(ic)}<span><b>${e(label)}</b><small>${e(blurb)}</small></span></a>\n    `;
	}
	// `:42-43`, with the last iteration's four spaces in front of `</nav>`.
	out += "  </nav>\n";
	out += "</main>\n";
	return out + pageEnd(settings);
};
