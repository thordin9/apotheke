// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The settings index (plan §5 Phase 2 S2.1d-e-a): `ControlPanelController::index()` `:31-34` —
//
//   return $this->page($this->view()->home(null), 200, true);
//
// — which is `Page::page()`'s `no-store` (`true`) around `ControlPanelView::home(null)` `:30-47`.
// `home(null)` is the whole page: the shell, a hint paragraph, and one link per `SettingsSchema::
// SECTIONS` row (twelve, `security` included because its route is live). There is no schema read, no
// settings row, no service and no extra — the page is the section list and nothing else, which is why
// it needs no reader v4 lacks (D357).
//
// The `null` is the toast argument, and it is the reason the page has no toast slot: `index()` passes
// `null`, so no `?done=` value can reach it and v3's `:44` can never print. The section pages are
// `sections.ts`; the document is `settings-view.ts`'s `settingsHomePage()`.
//
// CSRF and the permission are the route row's (`settings`) and the global filter's, as for every
// other page here. The render reads the session's token because the shell's menu prints it.

import { pageSettings } from "../auth/session-routes";
import { settingsHomePage } from "../html/settings-view";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { viewerOf } from "./sections";

/** `index()` `:31-34`: `home(null)` at 200 with `no-store`, no toast and nothing else. */
export const controlPanelHome = async (ctx: Ctx): Promise<Response> => {
	// The page prints the session's token in its meta tag and in the menu's sign-out form.
	await ctx.session.ensureToken();
	return html(settingsHomePage(pageSettings(ctx), viewerOf(ctx)));
};
