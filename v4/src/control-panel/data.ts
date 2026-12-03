// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `POST settings/import` (plan §5 Phase 2 S2.1d-c, D336): v3's `ControlPanelController::import()`
// `:106-129`, over the page S2.1d-b ported (`control-panel/pages.ts`) and the service S2.1c ported
// (`settings/service.ts`). The `data` section's page, save and reset arrived in S2.1d-d and live in
// `control-panel/sections.ts` with the other six plain sections.
//
// v3's `import()` `:106-129`, as this file answers it:
//
//   $file = getFile('file'); $tmp = ok ? tempName : ''
//   $json = $tmp !== '' ? SettingsService::readImportFile($tmp) : post('json')
//   try $r = import($json)
//   catch UserError → 422, the page, errors['_'] = the sentence
//   200, the page, toast "Imported N setting(s)", notes:
//     "Skipped <key>: <message>" per error, in the file's order;
//     "Ignored unknown or protected keys: a, b" — one note, once;
//     the token-cleared note, verbatim from `:124-126`.
//
// `readImportFile()` `:394-402` is not ported (D301): there is no filesystem in a Worker and the
// upload arrives as a `File` in `ctx.files` (the router's multipart parse, `src/http/form.ts`). What
// is ported is its bound: it read at most `IMPORT_MAX_BYTES + 1` bytes, and `import()` `:414-416`
// then refused a delivered length over the cap. So the upload is sliced to that many bytes and the
// cap is decided by `import()` on the delivered length — one code path for the file and for the
// `json` field, and v3's sentence is the service's own, never re-spelled here.
//
// The actor is the request's (`ctx.actor`, resolved by `resolveActor` for the route's permission),
// never a caller's: `import()` asks it the one question it has — is this the `admin` account — for
// SEC-M1's sign-in section. Sign-in off resolves the anonymous admin (`role: admin`, `anon: false`,
// `guest: true`), which admits, exactly as v3's `CurrentUser::admits()` does and as D300 records.
//
// CSRF is `sessioncsrf`'s, before the handler (v3's global filter): nothing here re-checks a token.

import { UserError } from "../auth/users";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { IMPORT_MAX_BYTES } from "../settings/service";
import { POST_PAGE_CACHE_CONTROL, renderSectionPage, settingsFor } from "./sections";

/** `ControlPanelController::import()` `:124-126`, verbatim — appended to the notes when it applies. */
export const TOKEN_CLEARED_NOTE =
	"The AI autofill token was cleared because the service address changed: enter it again under AI autofill.";

/** `POST settings/import` (`:190`): the upload (or the `json` field), then the page it answers. */
export const settingsImport = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const file = ctx.files.get("file") ?? null;
	let json: string;
	if (file !== null) {
		// `readImportFile()` `:394-402`'s bounded read: `maxBytes + 1` bytes, never the whole upload,
		// so a huge file costs one buffer and `import()`'s own size check says why it is refused.
		const bytes = new Uint8Array(await file.slice(0, IMPORT_MAX_BYTES + 1).arrayBuffer());
		json = new TextDecoder().decode(bytes);
	} else {
		json = ctx.post.get("json") ?? "";
	}

	const settings = await settingsFor(ctx);
	try {
		const result = await settings.import(json);
		const notes: string[] = [];
		for (const [key, message] of Object.entries(result.errors)) {
			notes.push(`Skipped ${key}: ${message}`);
		}
		if (result.ignored.length > 0) {
			notes.push(`Ignored unknown or protected keys: ${result.ignored.join(", ")}`);
		}
		if (result.token_cleared) {
			notes.push(TOKEN_CLEARED_NOTE);
		}
		const toast = `Imported ${result.applied} setting${result.applied === 1 ? "" : "s"}`;
		// A POST that renders, never redirects: v3's `page($this->sectionPage(…))` at 200.
		return html(await renderSectionPage(ctx, settings, "data", { toast, notes }), 200, {
			"Cache-Control": POST_PAGE_CACHE_CONTROL,
		});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		// `:114-116`: the same page at 422, the sentence in `errors['_']`, no toast.
		return html(await renderSectionPage(ctx, settings, "data", { errors: { _: error.message } }), 422, {
			"Cache-Control": POST_PAGE_CACHE_CONTROL,
		});
	}
};
