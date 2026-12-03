// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired, and `test/fixtures/php-settings-schema.json` was captured from
// `785fc514`.
//
// v3's `SettingsSchema::DEFINITIONS` — all 64 keys, one row each, in the file's own order: section,
// label, type, default, help, options. This is the metadata half of the schema and it is a
// transcription, not a design: every string below is `modules/Settings/SettingsSchema.php:59-137`
// verbatim, and `test/settings/schema.spec.ts` compares all six fields of every key with v3's own
// answer in the fixture. A typo here fails that test; the table cannot drift from v3 without the
// fixture disagreeing.
//
// The *defaults* are not computed here. `default` is v3's literal (a value, a `cfg:` path, `cfg_auth`
// or `cfg_hash`), and `SettingsSchema#default()` resolves it through `settingDefault()` in
// `src/db/settings-schema.ts`, which owns every computed default. Two tables, one owner each —
// metadata here, values there — and `schema.spec.ts` asserts they agree key for key.

import type { SettingSpec } from "../db/settings-schema";

/** The fourteen types `SettingsSchema::validate()` switches on (`:246-274`). */
export type SettingKind =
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

/**
 * v3's per-type `$o` (`SettingsSchema.php:59-137`), one bag with the fields each type reads: `max` and
 * `required` for `string`, `min`/`max`/`nullable` for the numeric types, `max` for `af_model`,
 * `options` for `enum`, `placeholder` for the forms. Nothing else is stored.
 */
export interface DefinitionOptions {
	readonly min?: number;
	readonly max?: number;
	readonly nullable?: boolean;
	readonly required?: boolean;
	readonly options?: Readonly<Record<string, string>>;
	readonly placeholder?: string;
}

/** One row of `DEFINITIONS`: `[section, label, type, default, help, options]`, named. */
export interface Definition {
	readonly section: string;
	readonly label: string;
	readonly kind: SettingKind;
	readonly def: SettingSpec;
	readonly help: string;
	readonly options: DefinitionOptions;
}

/** `SECTIONS` (`:27-41`): key => [label, blurb, icon], in v3's order. */
export const SECTIONS: ReadonlyArray<readonly [string, string, string, string]> = [
	["general", "General", "Name, tagline and the address printed on QR labels", "box"],
	["appearance", "Appearance", "Accent colour, logo and the default theme", "sun"],
	["locale", "Currency, dates & time", "Currency, number and date formats, time zone", "clock"],
	["list", "List", "Items per page, default sort and view", "filter"],
	["items", "New item defaults", "Values pre-filled when you add an item", "plus"],
	["limits", "Thresholds & limits", "Expiry window, loan period, saved filters, undo, stocktake", "alert"],
	["labels", "QR labels", "Label size, grid and what is printed", "qr"],
	["uploads", "Photos & uploads", "Upload size, photo and thumbnail sizes, quality, attachments", "camera"],
	["autofill", "AI autofill", "Suggestions from a photo, by your own autofill service", "sparkle"],
	["security", "Users & sign-in", "Accounts, roles, passwords; sign-in on or off", "lock"],
	["data", "Backup & data", "Backup, restore, CSV and settings export", "archive"],
	["system", "System", "Database and storage (read-only)", "sliders"],
];

/** `ACCENT_DEFAULT` (`:45`): the value `color` keeps in its own spelling rather than upper-casing. */
export const ACCENT_DEFAULT = "#5b3b8e";

/** `MONEY_FORMATS` (`:46`): the `money_format` enum's values and the samples the forms print. */
export const MONEY_FORMATS: Readonly<Record<string, string>> = {
	en: "1,234.56",
	de: "1.234,56",
	fr: "1 234,56",
	ch: "1’234.56",
	plain: "1234.56",
};

/** `DATE_FORMATS` (`:47`). */
export const DATE_FORMATS: Readonly<Record<string, string>> = {
	"Y-m-d": "2026-06-15",
	"d.m.Y": "15.06.2026",
	"d/m/Y": "15/06/2026",
	"m/d/Y": "06/15/2026",
	"j M Y": "15 Jun 2026",
};

/** `TIME_FORMATS` (`:48`). */
export const TIME_FORMATS: Readonly<Record<string, string>> = { "H:i": "14:30", "g:i A": "2:30 PM" };

/** `SORTS` (`:49`): the `default_sort` enum. */
export const SORTS: Readonly<Record<string, string>> = {
	recent: "Recently added",
	name: "Name",
	location: "Location",
	category: "Category",
	qty: "Quantity",
	value: "Value (highest first)",
};

/** `ATTACH_TYPE_SETS` (`:50`): the `attach_types` enum. */
export const ATTACH_TYPE_SETS: Readonly<Record<string, string>> = {
	pdf_images: "PDF and images",
	pdf: "PDF only",
	images: "Images only",
};

/** `AUTOFILL_SIDE_MIN` (`:52`): the smallest long edge an admin can pick for `autofill_image_size`. */
export const AUTOFILL_SIDE_MIN = 64;

/** `AUTOFILL_IMAGE_BYTES_MIN`/`_MAX` (`:54-55`): the bounds of an explicit `autofill_max_image_bytes`. */
export const AUTOFILL_IMAGE_BYTES_MIN = 65536;
export const AUTOFILL_IMAGE_BYTES_MAX = 10485760;

/** `BUILTIN_ACCOUNT_ROLES` (`:57`): `role` values before the roles table exists. */
export const BUILTIN_ACCOUNT_ROLES: Readonly<Record<string, string>> = {
	admin: "Admin",
	editor: "Editor",
	viewer: "Viewer",
};

/** `PROTECTED_TYPES` (`:59`): the types the generic forms, exports and imports skip. */
export const PROTECTED_TYPES: readonly SettingKind[] = ["secret", "internal"];

/**
 * Every key and its definition, in v3's definition order. `SETTING_ROWS` keeps the order because
 * `keys()` and every form walk the rows in the order the file declares them; `DEFINITIONS` is the
 * by-key view.
 */
export const SETTING_ROWS: ReadonlyArray<readonly [string, Definition]> = [
	[
		"app_name",
		{
			section: "general",
			label: "App name",
			kind: "string",
			def: "Apotheke",
			help: "Shown in the header, the window title and on the home screen.",
			options: { max: 40, required: true },
		},
	],
	[
		"app_tagline",
		{
			section: "general",
			label: "Tagline",
			kind: "string",
			def: "the storehouse for your stuff",
			help: "Shown on the sign-in page and in the page description.",
			options: { max: 80 },
		},
	],
	[
		"public_url",
		{
			section: "general",
			label: "Public address",
			kind: "url",
			def: "cfg:public_url",
			help: "Base URL printed in QR labels, e.g. http://192.168.1.10:9091. Empty = the address you are using right now.",
			options: {},
		},
	],
	[
		"accent",
		{
			section: "appearance",
			label: "Accent colour",
			kind: "color",
			def: "#5b3b8e",
			help: "Buttons, links and highlights. Lighter/darker variants are derived so text stays readable (WCAG AA) in light and dark mode.",
			options: {},
		},
	],
	[
		"theme_default",
		{
			section: "appearance",
			label: "Default theme",
			kind: "enum",
			def: "auto",
			help: "Used until someone picks Auto / Light / Dark in the menu on their device.",
			options: { options: { auto: "System (auto)", light: "Light", dark: "Dark" } },
		},
	],
	[
		"icon_background",
		{
			section: "appearance",
			label: "Icon background",
			kind: "color",
			def: "#FBF1E3",
			help: "Behind an uploaded PNG/JPEG/WebP logo in the home-screen and maskable app icons.",
			options: {},
		},
	],
	[
		"logo",
		{
			section: "appearance",
			label: "Logo",
			kind: "internal",
			def: "",
			help: "",
			options: {},
		},
	],
	[
		"currency",
		{
			section: "locale",
			label: "Currency",
			kind: "string",
			def: "cfg:currency",
			help: "ISO code or symbol shown with prices (EUR, USD, £, CHF …).",
			options: { max: 8, required: true },
		},
	],
	[
		"money_format",
		{
			section: "locale",
			label: "Number format",
			kind: "enum",
			def: "en",
			help: "How prices are written.",
			options: {
				options: { en: "1,234.56", de: "1.234,56", fr: "1 234,56", ch: "1’234.56", plain: "1234.56" },
			},
		},
	],
	[
		"currency_position",
		{
			section: "locale",
			label: "Currency position",
			kind: "enum",
			def: "after",
			help: "",
			options: {
				options: { after: "After the amount (12.50 EUR)", before: "Before the amount (EUR 12.50)" },
			},
		},
	],
	[
		"date_format",
		{
			section: "locale",
			label: "Date format",
			kind: "enum",
			def: "Y-m-d",
			help: "For purchase, expiry and lending dates.",
			options: {
				options: {
					"Y-m-d": "2026-06-15",
					"d.m.Y": "15.06.2026",
					"d/m/Y": "15/06/2026",
					"m/d/Y": "06/15/2026",
					"j M Y": "15 Jun 2026",
				},
			},
		},
	],
	[
		"time_format",
		{
			section: "locale",
			label: "Time format",
			kind: "enum",
			def: "H:i",
			help: "For times in the history.",
			options: { options: { "H:i": "14:30", "g:i A": "2:30 PM" } },
		},
	],
	[
		"timezone",
		{
			section: "locale",
			label: "Time zone",
			kind: "timezone",
			def: "cfg:timezone",
			help: "Decides what “today” is (overdue loans, expiry, statistics).",
			options: {},
		},
	],
	[
		"page_size",
		{
			section: "list",
			label: "Items per page",
			kind: "int",
			def: "cfg:page_size",
			help: "More items load with “Show more”.",
			options: { min: 1, max: 500 },
		},
	],
	[
		"default_sort",
		{
			section: "list",
			label: "Default sort",
			kind: "enum",
			def: "recent",
			help: "Order of the list when no sort is chosen.",
			options: {
				options: {
					recent: "Recently added",
					name: "Name",
					location: "Location",
					category: "Category",
					qty: "Quantity",
					value: "Value (highest first)",
				},
			},
		},
	],
	[
		"list_view",
		{
			section: "list",
			label: "View",
			kind: "enum",
			def: "grid",
			help: "Photo cards, or compact rows that fit more items on the screen.",
			options: { options: { grid: "Cards with photos", compact: "Compact rows" } },
		},
	],
	[
		"recent_limit",
		{
			section: "list",
			label: "Recently viewed",
			kind: "int",
			def: 8,
			help: "How many recently opened items the list shows above the results. 0 = hide.",
			options: { min: 0, max: 50 },
		},
	],
	[
		"recent_scope",
		{
			section: "list",
			label: "Recently viewed is kept",
			kind: "enum",
			def: "device",
			help: "",
			options: { options: { device: "Per device (a cookie)", install: "Shared by everyone" } },
		},
	],
	[
		"search_typos",
		{
			section: "list",
			label: "Typo tolerance in search",
			kind: "bool",
			def: true,
			help: "A word that matches nothing is also looked up with one or two letters different (“screwdrivr” finds “Screwdriver set”).",
			options: {},
		},
	],
	[
		"overview_open",
		{
			section: "list",
			label: "Show the overview open",
			kind: "bool",
			def: true,
			help: "Whether the statistics overview starts expanded (each device remembers its own choice afterwards).",
			options: {},
		},
	],
	[
		"default_quantity",
		{
			section: "items",
			label: "Quantity",
			kind: "int",
			def: 1,
			help: "",
			options: { min: 0, max: 1000000 },
		},
	],
	[
		"default_min_qty",
		{
			section: "items",
			label: "Running low at",
			kind: "int",
			def: null,
			help: "Empty = no low-stock warning for new items.",
			options: { min: 0, max: 1000000, nullable: true },
		},
	],
	[
		"default_tags",
		{
			section: "items",
			label: "Tags",
			kind: "tags",
			def: "",
			help: "Comma-separated, e.g. “home, new”.",
			options: { max: 500 },
		},
	],
	[
		"default_notes",
		{
			section: "items",
			label: "Notes",
			kind: "string",
			def: "",
			help: "Text pre-filled in the notes field.",
			options: { max: 500 },
		},
	],
	[
		"default_purchase_today",
		{
			section: "items",
			label: "Purchase date = today",
			kind: "bool",
			def: false,
			help: "Pre-fill the purchase date with today.",
			options: {},
		},
	],
	[
		"default_expiry_months",
		{
			section: "items",
			label: "Expires after (months)",
			kind: "int",
			def: null,
			help: "Pre-fill the expiry/warranty date this many months from today. Empty = no date.",
			options: { min: 1, max: 600, nullable: true },
		},
	],
	[
		"label_width_mm",
		{
			section: "labels",
			label: "Label width (mm)",
			kind: "int",
			def: 60,
			help: "Printed width of one label.",
			options: { min: 15, max: 200 },
		},
	],
	[
		"label_height_mm",
		{
			section: "labels",
			label: "Label height (mm)",
			kind: "int",
			def: 70,
			help: "Printed height of one label (the QR code shrinks to fit).",
			options: { min: 15, max: 280 },
		},
	],
	[
		"label_columns",
		{
			section: "labels",
			label: "Labels per row",
			kind: "int",
			def: 3,
			help: "Columns on a printed page (A4 fits 3 × 60 mm).",
			options: { min: 1, max: 10 },
		},
	],
	[
		"label_gap_mm",
		{
			section: "labels",
			label: "Gap between labels (mm)",
			kind: "int",
			def: 4,
			help: "0 for sticker sheets without a gap.",
			options: { min: 0, max: 30 },
		},
	],
	[
		"label_show_sub",
		{
			section: "labels",
			label: "Print the location / item count",
			kind: "bool",
			def: true,
			help: "The second line under the name.",
			options: {},
		},
	],
	[
		"label_show_url",
		{
			section: "labels",
			label: "Print the link",
			kind: "bool",
			def: true,
			help: "The address the QR code points to, in small print.",
			options: {},
		},
	],
	[
		"label_border",
		{
			section: "labels",
			label: "Print cut lines",
			kind: "bool",
			def: true,
			help: "A dashed border around each label.",
			options: {},
		},
	],
	[
		"expiry_soon_days",
		{
			section: "limits",
			label: "“Expiring soon” window (days)",
			kind: "int",
			def: "cfg:expiry_soon_days",
			help: "An item is expiring soon when its date is within this many days.",
			options: { min: 1, max: 3650 },
		},
	],
	[
		"lend_due_days",
		{
			section: "limits",
			label: "Default loan period (days)",
			kind: "int",
			def: null,
			help: "Pre-fill “due back” when lending an item. Empty = no due date.",
			options: { min: 1, max: 3650, nullable: true },
		},
	],
	[
		"saved_filters_max",
		{
			section: "limits",
			label: "Saved filters limit",
			kind: "int",
			def: 50,
			help: "Maximum number of saved filters.",
			options: { min: 1, max: 500 },
		},
	],
	[
		"undo_seconds",
		{
			section: "limits",
			label: "Undo window (seconds)",
			kind: "int",
			def: 30,
			help: "How long “Undo” is offered after editing, moving or deleting. Deleted photos and attachments stay on disk this long. 0 = no undo.",
			options: { min: 0, max: 3600 },
		},
	],
	[
		"stocktake_apply_moves",
		{
			section: "limits",
			label: "Stocktake: move misplaced items",
			kind: "bool",
			def: true,
			help: "When finishing a stocktake, items found in the checked location but recorded elsewhere are moved there (you can untick it each time).",
			options: {},
		},
	],
	[
		"max_photos",
		{
			section: "limits",
			label: "Photos per item",
			kind: "int",
			def: 12,
			help: "",
			options: { min: 1, max: 50 },
		},
	],
	[
		"max_upload_mb",
		{
			section: "uploads",
			label: "Maximum upload (MB)",
			kind: "int",
			def: "cfg:uploads.max_mb",
			help: "Per photo. PHP’s upload_max_filesize / post_max_size must be at least this large.",
			options: { min: 1, max: 200 },
		},
	],
	[
		"image_full_max",
		{
			section: "uploads",
			label: "Photo size (px)",
			kind: "int",
			def: "cfg:uploads.full_max",
			help: "Longest side of stored photos. Applies to new uploads.",
			options: { min: 320, max: 8000 },
		},
	],
	[
		"image_thumb_max",
		{
			section: "uploads",
			label: "Thumbnail size (px)",
			kind: "int",
			def: "cfg:uploads.thumb_max",
			help: "Longest side of list thumbnails. Applies to new uploads.",
			options: { min: 64, max: 2000 },
		},
	],
	[
		"jpeg_quality",
		{
			section: "uploads",
			label: "JPEG quality",
			kind: "int",
			def: 82,
			help: "40–95; thumbnails use 6 less.",
			options: { min: 40, max: 95 },
		},
	],
	[
		"attach_types",
		{
			section: "uploads",
			label: "Attachment types",
			kind: "enum",
			def: "pdf_images",
			help: "Receipts, manuals and warranty cards attached to an item. The real file type is checked, not the name.",
			options: { options: { pdf_images: "PDF and images", pdf: "PDF only", images: "Images only" } },
		},
	],
	[
		"attach_max_mb",
		{
			section: "uploads",
			label: "Attachment size limit (MB)",
			kind: "int",
			def: 10,
			help: "Per file. PHP’s upload_max_filesize / post_max_size must be at least this large.",
			options: { min: 1, max: 200 },
		},
	],
	[
		"attach_max_per_item",
		{
			section: "uploads",
			label: "Attachments per item",
			kind: "int",
			def: 10,
			help: "",
			options: { min: 1, max: 100 },
		},
	],
	[
		"autofill_enabled",
		{
			section: "autofill",
			label: "Suggest details from the photo",
			kind: "bool",
			def: false,
			help: "Off: Apotheke never contacts the service. On: each photo on the item form gets an Analyze button; tap it and a progress line shows while the service looks at the photo, then empty fields are pre-filled with suggestions you can keep or clear.",
			options: {},
		},
	],
	[
		"autofill_auto",
		{
			section: "autofill",
			label: "Analyze photos automatically",
			kind: "bool",
			def: false,
			help: "Off (recommended): nothing is sent until someone taps Analyze on a photo. On: every photo picked on the item form is sent to the service right away, as in Apotheke 2.3.",
			options: {},
		},
	],
	[
		"autofill_url",
		{
			section: "autofill",
			label: "Service address",
			kind: "url",
			def: "",
			help: "Where your autofill service runs, e.g. http://192.168.1.10:8080 (without /v1). The photo is sent there, resized to about 1024 px.",
			options: { placeholder: "http://192.168.1.10:8080" },
		},
	],
	[
		"autofill_timeout",
		{
			section: "autofill",
			label: "Timeout (seconds)",
			kind: "int",
			def: 50,
			help: "How long to wait for suggestions. Saving an item never waits for them. Set it about 5 s above the service’s own timeout: 50 for the default Jetson setup (the service gives up after 45 s). When the service says its model is still loading, Apotheke waits as long as it asks (up to this timeout) and tries once more.",
			options: { min: 3, max: 60 },
		},
	],
	[
		"autofill_model",
		{
			section: "autofill",
			label: "Model",
			kind: "af_model",
			def: "",
			help: "Which of the service’s models looks at the photos. Switching models makes the next photo slower while the service loads it.",
			options: { max: 120 },
		},
	],
	[
		"autofill_image_size",
		{
			section: "autofill",
			label: "Image size",
			kind: "af_size",
			def: 0,
			help: "Long edge of the photo sent to the service. Smaller is faster; larger can read small print. Photos are never enlarged.",
			options: { min: 0, max: 4096 },
		},
	],
	[
		"autofill_max_image_bytes",
		{
			section: "autofill",
			label: "Maximum image size (bytes)",
			kind: "af_bytes",
			def: "auto",
			help: "Largest JPEG sent to the service. auto uses the service’s limit, or 983040 when the service has not said. A number from 65536 to 10485760 is capped to the service’s enforced limit, otherwise to the limit it advertises, and used as entered only when the service has not said. The stored photo is not changed.",
			options: {},
		},
	],
	[
		"autofill_token",
		{
			section: "autofill",
			label: "Access token",
			kind: "secret",
			def: "",
			help: "",
			options: {},
		},
	],
	[
		"auth_enabled",
		{
			section: "security",
			label: "Require sign-in",
			kind: "internal",
			def: "cfg_auth",
			help: "",
			options: {},
		},
	],
	[
		"auth_guest_disabled",
		{
			section: "security",
			label: "Disable guest browsing",
			kind: "bool",
			def: true,
			help: "On: visitors must sign in before they see anything. Off: they can look around with the permissions of the Guest role.",
			options: {},
		},
	],
	[
		"auth_register_disabled",
		{
			section: "security",
			label: "Disable registrations",
			kind: "bool",
			def: true,
			help: "Off: anyone who can reach this address can create an account at /register (limited to 5 per hour per address).",
			options: {},
		},
	],
	[
		"auth_register_role",
		{
			section: "security",
			label: "Role for new registrations",
			kind: "role",
			def: "viewer",
			help: "Admin cannot be chosen.",
			options: {},
		},
	],
	[
		"auth_register_approval",
		{
			section: "security",
			label: "Registrations need an admin’s approval",
			kind: "bool",
			def: false,
			help: "New accounts can only sign in once an admin approves them under Users.",
			options: {},
		},
	],
	[
		"session_days",
		{
			section: "security",
			label: "Stay signed in for (days)",
			kind: "int",
			def: 30,
			help: "The longest a sign-in lasts, counted from sign-in. Later visits do not extend it. The server ends it when this time has passed.",
			options: { min: 1, max: 365 },
		},
	],
	[
		"session_idle_hours",
		{
			section: "security",
			label: "Sign out after idle (hours)",
			kind: "int",
			def: 168,
			help: "End a sign-in after this many hours with no request. 1–8760 (365 days). The stay-signed-in limit above still applies.",
			options: { min: 1, max: 8760 },
		},
	],
	[
		"trust_proxy",
		{
			section: "security",
			label: "Trust the reverse proxy",
			kind: "bool",
			def: false,
			help: "Turn on only when the app sits behind your own HTTPS proxy (nginx, Caddy, Traefik) that sets X-Forwarded-Proto. Then sign-in cookies are marked Secure. Leave off when the app is reachable directly.",
			options: {},
		},
	],
	[
		"import_create_missing",
		{
			section: "data",
			label: "CSV import creates missing entries",
			kind: "bool",
			def: true,
			help: "Pre-ticks “Create missing locations, categories and tags” on the import screen.",
			options: {},
		},
	],
	[
		"password_hash",
		{
			section: "security",
			label: "Password (before accounts; moved to the user “admin” by migration 0018)",
			kind: "secret",
			def: "cfg_hash",
			help: "",
			options: {},
		},
	],
];

/** The by-key view of `SETTING_ROWS`. */
export const DEFINITIONS: Readonly<Record<string, Definition>> = Object.fromEntries(SETTING_ROWS);
