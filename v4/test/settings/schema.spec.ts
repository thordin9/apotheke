// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired, and the fixture was dumped from `785fc514`.
//
// `SettingsSchema` against v3's own answers (plan §5 Phase 2 S2.1b, D290). The oracle is the fixture:
// `gen-settings-fixture.sh` dumps `modules/Settings/SettingsSchema.php` and runs each type's samples
// through v3's `validate()`, so every string asserted here is v3's, not a re-reading of it.
//
// What is asserted, and why each case exists:
//
//   * all 64 rows, all six fields, in v3's order — `src/settings/definitions.ts` is a transcription and
//     this is the case that keeps it one;
//   * the twelve sections and the constants, field for field;
//   * for each of the fourteen types, v3's accepted sample answering v3's typed value, and v3's
//     refused sample answering v3's sentence byte for byte;
//   * the two tables agreeing: `DEFINITIONS[key].def` is the same literal (or `cfg:` path, or
//     `cfg_auth`/`cfg_hash`) as `SETTING_SPECS`, so the metadata and the defaults cannot drift apart;
//   * `timezone` against the shipped list (D290: generated data, never the worker's ICU build), with
//     `UTC` admitted by the schema's own branch because PHP 8.4 does not list it;
//   * `role` against the injected map — v4's roles, never v3's table — and never `admin`.
//
// Not here, and named: `values()`, `save()` and `store()` are `test/settings/service.spec.ts`; the
// time-zone list is also compared by `check-settings-fixture.mjs`, which runs in CI without PHP.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { SETTING_SPECS } from "../../src/db/settings-schema";
import { loadConfig } from "../../src/platform/config";
import {
	ACCENT_DEFAULT,
	ATTACH_TYPE_SETS,
	AUTOFILL_IMAGE_BYTES_MAX,
	AUTOFILL_IMAGE_BYTES_MIN,
	AUTOFILL_SIDE_MIN,
	BUILTIN_ACCOUNT_ROLES,
	DATE_FORMATS,
	DEFINITIONS,
	MONEY_FORMATS,
	SECTIONS,
	SETTING_ROWS,
	SORTS,
	TIME_FORMATS,
} from "../../src/settings/definitions";
import { SettingsSchema } from "../../src/settings/schema";
import { TIMEZONES } from "../../src/settings/timezones";
import fixture from "../fixtures/php-settings-schema.json";

/** v3's row type: `[section, label, type, default, help, options]`. */
type PhpRow = [string, string, string, string | number | boolean | null, string, Record<string, unknown>];

const php = fixture.definitions as unknown as Record<string, PhpRow>;
const schema = new SettingsSchema();

/** What each type's sample should be: the fixture's own `value`, or its sentence. */
const samples = fixture.samples as unknown as ReadonlyArray<{
	key: string;
	type: string;
	accepted: { raw: unknown; value: unknown };
	refused: { raw: unknown; message: string };
}>;

describe("SettingsSchema::definitions()", () => {
	it("reproduces all 64 of v3's rows, all six fields, in v3's order", () => {
		expect(Object.keys(php)).toHaveLength(64);
		expect(schema.keys()).toEqual(Object.keys(php));
		expect(schema.definitions()).toBe(DEFINITIONS);
		expect(SETTING_ROWS.map(([key]) => key)).toEqual(Object.keys(php));
		for (const [key, row] of Object.entries(php)) {
			const [section, label, kind, def, help, options] = row;
			const built = DEFINITIONS[key];
			expect({
				key: key,
				section: built?.section,
				label: built?.label,
				kind: built?.kind,
				def: built?.def,
			}).toEqual({
				key,
				section,
				label,
				kind,
				def,
			});
			expect({ key: key, help: built?.help }).toEqual({ key, help });
			// PHP writes "no options" as an empty array; the fixture keeps it, the port spells it {}.
			const noOptions = Array.isArray(options) && options.length === 0;
			expect({ key: key, options: built?.options }).toEqual({ key, options: noOptions ? {} : options });
		}
	});

	it("has v3's twelve sections, label, blurb and icon, in v3's order", () => {
		const sections = fixture.sections as unknown as Record<string, [string, string, string]>;
		expect(Object.keys(sections)).toHaveLength(12);
		expect(SECTIONS).toEqual(
			Object.entries(sections).map(([key, [label, blurb, icon]]) => [key, label, blurb, icon]),
		);
	});

	it("answers v3's constants: the accent, the four enums, the three bounds, the builtin roles", () => {
		const constants = fixture.constants as unknown as {
			accent_default: string;
			money_formats: Record<string, string>;
			date_formats: Record<string, string>;
			time_formats: Record<string, string>;
			sorts: Record<string, string>;
			attach_type_sets: Record<string, string>;
			autofill_side_min: number;
			autofill_image_bytes_min: number;
			autofill_image_bytes_max: number;
			builtin_account_roles: Record<string, string>;
		};
		expect(ACCENT_DEFAULT).toBe(constants.accent_default);
		expect(MONEY_FORMATS).toEqual(constants.money_formats);
		expect(DATE_FORMATS).toEqual(constants.date_formats);
		expect(TIME_FORMATS).toEqual(constants.time_formats);
		expect(SORTS).toEqual(constants.sorts);
		expect(ATTACH_TYPE_SETS).toEqual(constants.attach_type_sets);
		expect(AUTOFILL_SIDE_MIN).toBe(constants.autofill_side_min);
		expect(AUTOFILL_IMAGE_BYTES_MIN).toBe(constants.autofill_image_bytes_min);
		expect(AUTOFILL_IMAGE_BYTES_MAX).toBe(constants.autofill_image_bytes_max);
		expect(BUILTIN_ACCOUNT_ROLES).toEqual(constants.builtin_account_roles);
	});

	it("carries the default of every key exactly as SETTING_SPECS spells it", () => {
		const specs = new Map(SETTING_SPECS);
		expect(specs.size).toBe(64);
		for (const [key, row] of Object.entries(php)) {
			expect({ key: key, def: DEFINITIONS[key]?.def }).toEqual({ key, def: row[3] });
			expect({ key: key, spec: specs.get(key) }).toEqual({ key, spec: row[3] });
		}
	});

	it("gives a config-backed default through settingDefault(), and null for a row it cannot validate", () => {
		const config = loadConfig(env);
		// `cfg:public_url` resolves to the config's own value (the fixture box's default is the app URL).
		expect(schema.default("public_url", config)).toBe(config.publicUrl);
		expect(schema.default("app_name", config)).toBe("Apotheke");
		expect(schema.default("auth_enabled", config)).toBe(true);
		// `cfg_hash` is the seed's business: this answers "" because hashing is async (settings-schema.ts).
		expect(schema.default("password_hash", config)).toBe("");
	});
});

describe("SettingsSchema::validate()", () => {
	it("has a sample for each of the fourteen types in the table", () => {
		const kinds = new Set(Object.values(php).map((row) => row[2]));
		expect(kinds.size).toBe(14);
		expect(samples).toHaveLength(14);
		expect(samples.map((s) => s.type).sort()).toEqual([...kinds].sort());
	});

	for (const sample of samples) {
		it(`accepts v3's ${sample.type} sample and answers v3's value`, () => {
			expect(schema.validate(sample.key, sample.accepted.raw)).toEqual(sample.accepted.value);
		});

		it(`refuses v3's ${sample.type} sample with v3's sentence`, () => {
			let thrown: unknown;
			try {
				schema.validate(sample.key, sample.refused.raw);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(UserError);
			expect((thrown as UserError).message).toBe(sample.refused.message);
			expect((thrown as UserError).status).toBe(422);
		});
	}

	it("answers v3's own sentence for an unknown key", () => {
		expect(() => schema.validate("nope", "x")).toThrow(new UserError("Unknown setting “nope”.", 422));
	});

	it("keeps int's bounds on both ends, in v3's sentence", () => {
		// `autofill_timeout` is 3–60; the sample above is the low end.
		expect(schema.validate("autofill_timeout", "60")).toBe(60);
		expect(() => schema.validate("autofill_timeout", "61")).toThrow(
			new UserError("Timeout (seconds): between 3 and 60.", 422),
		);
		expect(() => schema.validate("autofill_timeout", "2.5")).toThrow(
			new UserError("Timeout (seconds): enter a whole number.", 422),
		);
		expect(schema.validate("default_min_qty", "")).toBeNull();
	});

	it("normalises tags the way Text::tags() does, keeping the first spelling of a folded name", () => {
		expect(schema.validate("default_tags", " Box, box ,#Shelf; A\nB ")).toBe("Box, Shelf, A, B");
	});

	it("upper-cases a colour but keeps the two defaults in their stored spelling", () => {
		expect(schema.validate("accent", "#c8502d")).toBe("#C8502D");
		expect(schema.validate("accent", "abc")).toBe("#AABBCC");
		expect(schema.validate("accent", "#5b3b8e")).toBe(ACCENT_DEFAULT);
		expect(schema.validate("accent", "#4F46E5")).toBe("#4f46e5");
	});

	it("lower-cases only the scheme of a url and strips its trailing slashes", () => {
		expect(schema.validate("autofill_url", "HTTPS://Example.COM:8080/v1//")).toBe(
			"https://Example.COM:8080/v1",
		);
		expect(schema.validate("autofill_url", "")).toBe("");
	});

	it("accepts every shipped time zone and UTC, and refuses anything else", () => {
		expect(TIMEZONES).toHaveLength((fixture.timezones as unknown as readonly string[]).length);
		expect(TIMEZONES).toEqual(fixture.timezones);
		expect(schema.validate("timezone", "Europe/Athens")).toBe("Europe/Athens");
		expect(schema.validate("timezone", "UTC")).toBe("UTC");
		expect(() => schema.validate("timezone", "utc")).toThrow(
			new UserError("Time zone: unknown time zone.", 422),
		);
	});

	it("validates a role against the injected map and never accepts admin", () => {
		const withRoles = schema.withAccountRoles({ admin: "Admin", editor: "Editor", nurse: "Nurse" });
		expect(withRoles.validate("auth_register_role", "nurse")).toBe("nurse");
		expect(() => withRoles.validate("auth_register_role", "viewer")).toThrow(
			new UserError("Role for new registrations: choose a role other than admin.", 422),
		);
		expect(() => withRoles.validate("auth_register_role", "admin")).toThrow(UserError);
	});

	it("refuses a list where a scalar belongs, in each type's own words", () => {
		expect(() => schema.validate("app_name", ["x"])).toThrow(new UserError("App name: invalid.", 422));
		expect(() => schema.validate("autofill_timeout", {})).toThrow(
			new UserError("Timeout (seconds): enter a number.", 422),
		);
	});
});

describe("SettingsSchema's accessors", () => {
	it("drops the protected types from a section's form keys", () => {
		expect(schema.sectionKeys("security")).not.toContain("auth_enabled");
		expect(schema.sectionKeys("security")).not.toContain("password_hash");
		expect(schema.sectionKeys("autofill")).not.toContain("autofill_token");
		expect(schema.sectionKeys("autofill")).toContain("autofill_url");
		expect(schema.sectionKeys("nope")).toEqual([]);
	});

	it("answers has/section/type/isProtected/isSecret for every row", () => {
		for (const [key, row] of Object.entries(php)) {
			expect(schema.has(key)).toBe(true);
			expect(schema.section(key)).toBe(row[0]);
			expect(schema.type(key)).toBe(row[2]);
			expect(schema.isProtected(key)).toBe(row[2] === "secret" || row[2] === "internal");
			expect(schema.isSecret(key)).toBe(row[2] === "secret");
		}
		expect(schema.has("nope")).toBe(false);
		expect(schema.section("nope")).toBeNull();
		expect(schema.type("nope")).toBeNull();
	});
});
