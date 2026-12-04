// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `ControlPanelPages::sectionPage()` (plan §5 Phase 2 S2.1d-b):
// `modules/ControlPanel/Controllers/ControlPanelPages.php:35-82`, ported for the `data` section.
//
// v3 builds the form's rows here — `sectionKeys($section)`, each key's definition, the default
// `SettingsSchema::default()` answers for it, and the value the stored row holds (or the one a
// refused submission sent back) — and hands them to the view, which prints them. The split is kept
// because it is where the two questions live: *which* keys a section edits is the schema's, *how* a
// field looks is the view's.
//
// What is not here, and is refused by name rather than stubbed (`settings-view.ts`'s
// `UNPORTED_SECTIONS` throws): the extra `autofill` (`AutofillService` + `AutofillView`) adds. It needs
// a reader and an outbound call this tree does not have, and a page rendered without its card is a
// different page, not a smaller one. `appearance`'s two values (`logo` + `logoUrl`, `:49-53`,
// S2.1d-e-b), `items`' two default-entry lists (`:54-66`, S2.1d-e-c) and `system`'s facts (`:67-72`,
// S2.1d-e-d) do have one, and arrive as `SectionPageArgs.extra` — the page's own bytes are still the
// view's.

import type { SettingValue } from "../db/settings-schema";
import type { MenuViewer } from "../html/menu";
import type { PageSettings } from "../html/page";
import {
	type SectionExtra,
	type SettingField,
	type SettingsSectionView,
	settingsSectionPage,
} from "../html/settings-view";
import type { AppConfig } from "../platform/config";
import { SECTIONS } from "../settings/definitions";
import type { SettingsSchema } from "../settings/schema";

/** What the section page needs: the schema, the values, the config and the request's own page. */
export interface SectionPageDeps {
	readonly schema: SettingsSchema;
	/** `SettingsService::values()`: every key typed, a bad row falling back to its default. */
	readonly values: Readonly<Record<string, SettingValue>>;
	/** `service('apothekeConfig')`: what `SettingsSchema::default()` resolves `cfg:` through. */
	readonly config: AppConfig;
	readonly page: PageSettings;
	readonly viewer: MenuViewer | null;
	/** `DateTimeZone::listIdentifiers()`, for the `timezone` select. */
	readonly timezones: readonly string[];
	/** `public_url('')`, the `url` field's placeholder. */
	readonly publicBase: string;
}

/** What the controller passes besides the section: re-submitted values, errors, a toast, notes. */
export interface SectionPageArgs {
	/** `$values` by key: a re-submitted value wins; absent or null keeps the stored one (`??`). */
	readonly values?: Readonly<Record<string, unknown>>;
	readonly errors?: Readonly<Record<string, string>>;
	readonly toast?: string | null;
	readonly notes?: readonly string[];
	/**
	 * The section's own parts (`$extra`, `ControlPanelPages.php:49-79`). `appearance`'s `logo` and
	 * `logoUrl` arrive resolved rather than resolved here: `Branding::logoUrl()` asks the brand store,
	 * and that read is asynchronous while this builder is not.
	 */
	readonly extra?: SectionExtra;
}

/** `SettingsSchema::SECTIONS[$section]`'s first two fields; an unknown section is a caller's bug. */
const sectionText = (section: string): { label: string; desc: string } => {
	const row = SECTIONS.find(([key]) => key === section);
	if (row === undefined) {
		throw new Error(`Unknown settings section ${section}`);
	}
	return { label: row[1], desc: row[2] };
};

/** `sectionPage()` `:35-82`: the whole document, from the schema's rows to the view's bytes. */
export const sectionPage = (deps: SectionPageDeps, section: string, args: SectionPageArgs = {}): string => {
	const { schema } = deps;
	const definitions = schema.definitions();
	const overrides = args.values ?? {};
	const fields: SettingField[] = [];
	for (const key of schema.sectionKeys(section)) {
		const definition = definitions[key];
		if (definition === undefined) {
			throw new Error(`Setting ${key} is in section ${section} but has no definition`);
		}
		fields.push({
			key,
			label: definition.label,
			type: definition.kind,
			def: schema.default(key, deps.config),
			help: definition.help,
			options: definition.options,
			// `$values[$key] ?? $settings->get($key)`: a re-submitted value wins, a null does not.
			value: overrides[key] ?? deps.values[key] ?? null,
		});
	}

	const view: SettingsSectionView = {
		section,
		text: sectionText(section),
		fields,
		errors: args.errors ?? {},
		toast: args.toast ?? null,
		notes: args.notes ?? [],
		timezones: deps.timezones,
		publicBase: deps.publicBase,
		// Absent rather than `undefined`: `exactOptionalPropertyTypes` is on, and a view with no extra
		// is a view whose `$extra` the controller never filled.
		...(args.extra === undefined ? {} : { extra: args.extra }),
	};
	return settingsSectionPage(deps.page, deps.viewer, view);
};
