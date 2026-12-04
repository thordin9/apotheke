// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired; the fixture was captured from `785fc514`.
//
// `GET /api/v1/settings` and the ten `GET /api/v1/settings/{section}` answers (plan §5 S2.1e):
// v3's `modules/ControlPanel/Controllers/Api/SettingsController.php`, 83 lines, ported in whole —
// `SECTIONS` `:22`, `index()` `:25-28`, `show()` `:31-40`, `matches()` `:43-56`, `section()`
// `:59-82`.
//
// **The ETag is the oracle, not a nicety.** `:79` hashes `json_encode($body, JSON_UNESCAPED_UNICODE |
// JSON_UNESCAPED_SLASHES)` — the body *without* `etag` — so a single byte anywhere in an answer
// (key order, an `(object)` cast, a unicode dash, an unescaped slash, a float's spelling) changes the
// digest. `test/http/settings-api.spec.ts` compares the digest AND the bytes against the eleven
// answers `gen-api-fixture.sh` captured, so "the JSON shape is v3's" is measured rather than
// asserted. That is also why the answer is written as a *string* here: re-encoding the object would
// be a second encoder whose disagreements the ETag could not see.
//
// PHP's `json_encode` with those two flags and JavaScript's `JSON.stringify` agree byte for byte on
// every value a setting can hold — strings (both leave `/` and non-ASCII raw), integers, booleans,
// and the `(object)` casts (`(object)[]` is `{}`, which a JS `{}` is). They part on one thing only:
// a float. `1.0` is `1.0` to PHP and `1` to JavaScript. No setting type is a float (`:246-274`'s
// fourteen are string, int, bool, enum, color, timezone, url, tags, secret, internal, role,
// af_model, af_size, af_bytes), so no answer here can carry one; `assertJsonEncodable` refuses a
// non-integer number rather than letting such a value reach a digest that would then differ from
// v3's silently.
//
// The rest, as v3 has it:
//
//   * `sections` is the ten of `SECTIONS` `:22`, in that order — `security` is the users
//     permission's API and `system` is not settings at all.
//   * each section carries `section`, `title`, `description` (the Control Panel's own
//     `SettingsSchema::SECTIONS` pair, `:36`), `values` (built from `sectionKeys()`, so a
//     write-only secret or an internal key is never in one), `fields` (`key`, `label`, `type`,
//     `default`, `help`, `rules`), `token_set` for `autofill` alone, then `etag`.
//   * `rules` is the definition's own bag (`:70`), cast to an object, so a key with no rules
//     answers `{}` and not `[]`.
//   * `If-None-Match` is weak comparison (RFC 9110 §13.1.2, `:43-56`): `*` always matches, a comma
//     list matches any member, and a `W/` tag matches its strong form. A match is 304 with the same
//     ETag and `no-store`, and no `Content-Type` — that absence is in the capture.
//   * a section outside the ten is the router's own 404: the generated table has no catch-all row,
//     so `ApiController::notFound` answers it, not this file.

import { env } from "cloudflare:workers";
import type { SettingValue } from "../db/settings-schema";
import type { Ctx } from "../http/filters";
import { apiHeaders } from "../http/problem";
import { loadConfig } from "../platform/config";
import { type Definition, SECTIONS } from "../settings/definitions";
import type { Settings } from "../settings/service";
import { settingsFor } from "./sections";

/**
 * `SettingsController::SECTIONS` `:22`: the sections this API reads, in the answer's order. The
 * Control Panel's forms minus System (which is not settings) and minus `security` (the users
 * permission's own API).
 */
export const API_SECTIONS: readonly string[] = [
	"general",
	"appearance",
	"locale",
	"list",
	"items",
	"limits",
	"labels",
	"uploads",
	"autofill",
	"data",
];

/** One field of an answer: `:71`. */
interface Field {
	readonly key: string;
	readonly label: string;
	readonly type: string;
	readonly default: SettingValue;
	readonly help: string;
	readonly rules: Readonly<Record<string, unknown>>;
}

/** A section's answer (`section()` `:59-82`), before encoding. */
interface SectionAnswer {
	readonly body: Record<string, unknown>;
	/** `"` + sha256 hex of `body` encoded + `"` (`:79`). */
	readonly etag: string;
}

/**
 * The one value type mismatch left between the two encoders (see the header). A float would be
 * spelled `1.0` by PHP and `1` by JavaScript, so it is refused here rather than written into an
 * answer whose ETag then disagrees with v3's for no visible reason.
 */
const assertJsonEncodable = (value: unknown, where: string): void => {
	if (typeof value === "number" && !Number.isInteger(value)) {
		throw new Error(`${where}: a float cannot be encoded the way PHP encodes it`);
	}
	if (Array.isArray(value)) {
		for (const item of value) assertJsonEncodable(item, where);
		return;
	}
	if (typeof value === "object" && value !== null) {
		for (const item of Object.values(value)) assertJsonEncodable(item, where);
	}
};

/** The sha256 hex of the answer's own bytes: `hash('sha256', (string)json_encode(...))`. */
const digest = async (text: string): Promise<string> => {
	const bytes = new TextEncoder().encode(text);
	const sum = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(sum)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** The `[label, blurb]` pair `SettingsSchema::SECTIONS` carries for a section. */
const sectionTitle = (section: string): readonly [string, string] => {
	const row = SECTIONS.find(([key]) => key === section);
	if (row === undefined) {
		throw new Error(`no section ${section}`);
	}
	return [row[1], row[2]];
};

/** One section's answer, encoded twice on purpose: once to hash, once with its own `etag` inside. */
const sectionAnswer = async (settings: Settings, section: string): Promise<SectionAnswer> => {
	const schema = settings.schema();
	const config = loadConfig(env);
	const definitions: Readonly<Record<string, Definition>> = schema.definitions();
	const values: Record<string, SettingValue> = {};
	const fields: Field[] = [];
	for (const key of schema.sectionKeys(section)) {
		const definition = definitions[key];
		if (definition === undefined) {
			throw new Error(`${section}.${key}: no definition`);
		}
		// `$values[$key] = $settings->get($key)` `:70`.
		const value = await settings.get(key);
		assertJsonEncodable(value, `${section}.${key}`);
		values[key] = value;
		fields.push({
			key,
			label: definition.label,
			type: definition.kind,
			default: schema.default(key, config),
			help: definition.help,
			// `(object)$rules` `:72`.
			rules: definition.options as unknown as Record<string, unknown>,
		});
	}
	const [title, description] = sectionTitle(section);
	const body: Record<string, unknown> = { section, title, description, values, fields };
	if (section === "autofill") {
		// `:76-78`: whether a token is stored — never the token.
		body.token_set = (await settings.autofillToken()) !== "";
	}
	const etag = `"${await digest(JSON.stringify(body))}"`;
	body.etag = etag;
	return { body, etag };
};

/**
 * `matches()` `:43-56`: RFC 9110 §13.1.2's weak comparison. `*` matches anything, a comma list
 * matches when any member does, and a `W/` prefix is stripped before the compare — so a client that
 * sends the weak form of the tag still gets its 304.
 */
export const matches = (header: string, etag: string): boolean => {
	if (header.trim() === "*") {
		return true;
	}
	for (const raw of header.split(",")) {
		const tag = raw.trim();
		if ((tag.startsWith("W/") ? tag.slice(2) : tag) === etag) {
			return true;
		}
	}
	return false;
};

/** A JSON answer written as bytes: the ETag hashes the string, so the string is what is sent. */
const encoded = (
	ctx: Ctx,
	text: string,
	status: number,
	extra: Readonly<Record<string, string>> = {},
): Response =>
	new Response(status === 304 ? null : text, {
		status,
		headers: {
			...apiHeaders(ctx.config.https),
			// A 304 carries no `Content-Type` in v3's answer, and the capture says so.
			...(status === 304 ? {} : { "Content-Type": "application/json; charset=utf-8" }),
			...extra,
		},
	});

/** `index()` `:25-28`: every section, in `SECTIONS` order, each with its own ETag inside. */
export const apiSettingsIndex = async (ctx: Ctx): Promise<Response> => {
	const settings = await settingsFor(ctx);
	const sections = [];
	for (const section of API_SECTIONS) {
		sections.push((await sectionAnswer(settings, section)).body);
	}
	return encoded(ctx, JSON.stringify({ sections }), 200);
};

/** `show()` `:31-40`: one section, its ETag in the body and in the header, or a 304. */
export const apiSettingsShow =
	(section: string) =>
	async (ctx: Ctx): Promise<Response> => {
		const settings = await settingsFor(ctx);
		const answer = await sectionAnswer(settings, section);
		if (matches(ctx.request.headers.get("If-None-Match") ?? "", answer.etag)) {
			return encoded(ctx, "", 304, { ETag: answer.etag });
		}
		return encoded(ctx, JSON.stringify(answer.body), 200, { ETag: answer.etag });
	};
