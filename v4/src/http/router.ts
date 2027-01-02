// The router (plan §5 S0.5): match, run the filters, dispatch, run the after filters.
//
// It is deliberately thin. The decisions live in the filters and the matching lives in
// `route-table.ts`; this file only knows the order CI4 applies them in and what a refusal means:
//
//   1. resolve the route from the generated table (HEAD already looked up as GET);
//   2. run the before chain — a refusal returns at once, skipping the handler and the globals after
//      filters, but still getting the *required* after filters (CodeIgniter::run does that too);
//   3. dispatch the matched route's handler;
//   4. run the after chain (globals, then required).
//
// The handlers are registered one route at a time as their slice lands: `/login`, `/logout`,
// `/consent`, `/claim`, the Users & sign-in pages (S1.2, S1.3), the four `/api/v1` session routes
// (S1.4), `/account` with its two POSTs (S1.5), P2's `/api/v1/branding`, the three read-only
// `/api/v1/users|roles|security` reads, the five public branding paths (D200), the document itself
// (D206) and P5's two stored-backup reads (D210). Every other
// controller arrives in P1/P2; until then a request
// that survives the chain — a
// route whose permission is `none` or `public`, on a safe method — gets 501 and nothing else. That is
// what makes the fail-closed promise checkable: no route in the table answers 2xx except the ones a
// slice has named here.

import { activityPage } from "../activity/page";
import { accountHandler, accountSignOutHandler } from "../auth/account-routes";
import { apiMe, apiSessionCreate, apiSessionDelete, apiSessionShow } from "../auth/api-session";
import { resolveActor } from "../auth/permission";
import { registerHandler } from "../auth/register";
import { roleHandler, securityPageHandler, userHandler } from "../auth/security-routes";
import { passwordHandler, securityResetHandler, securitySaveHandler } from "../auth/security-writes";
import { claimHandler, consentHandler, logoutHandler, signInHandler } from "../auth/session-routes";
import { apiRoles, apiSecurity, apiUsers } from "../auth/users-api";
import { apiBackup, apiBackups } from "../backup/api";
import { backupZip } from "../backup/download";
import { backupCheck, backupConfirm, backupPageHandler, backupUpload } from "../backup/page";
import {
	apiRestoreChunk,
	apiRestoreConfirm,
	apiRestoreCreate,
	apiRestoreDelete,
	apiRestoreFinish,
	apiRestoreShow,
} from "../backup/restores-api";
import { logo } from "../brand/logo";
import { brand, favicon, labels, manifest, theme } from "../brand/web";
import { apiBranding } from "../branding";
import { barcodePage, lookupBarcode } from "../catalog/barcode";
import { bulk } from "../catalog/bulk";
import { duplicate } from "../catalog/duplicate";
import { filtersAct, filtersCreate, filtersIndex } from "../catalog/filters-page";
import { itemCreate, itemEdit } from "../catalog/item-form-page";
import { itemShow } from "../catalog/item-page";
import { itemSave, refused } from "../catalog/item-save-page";
import { itemDelete, itemUndo } from "../catalog/item-undo-page";
import { labelPage } from "../catalog/labels";
import { listIndex, listStats } from "../catalog/list-page";
import { lending } from "../catalog/loans";
import { mergePage } from "../catalog/merge";
import { quantityPage } from "../catalog/quantity";
import { stocktakePage } from "../catalog/stocktake-page";
import { settingsImport } from "../control-panel/data";
import { settingsExport } from "../control-panel/export";
import { controlPanelHome } from "../control-panel/home";
import { HANDLED_SECTIONS, sectionReset, sectionSave, sectionShow } from "../control-panel/sections";
import { API_SECTIONS, apiSettingsIndex, apiSettingsShow } from "../control-panel/settings-api";
import { QuotaExceeded } from "../db/quotas";
import { favouriteClearRecent, favouriteStar } from "../favourites/controller";
import type { PageSettings } from "../html/page";
import {
	apiImportCommit,
	apiImportCreate,
	apiImportPreview,
	apiImportShow,
	exportCsv,
} from "../import-export/api";
import { importIndex, importPage } from "../import-export/import-page";
import { apiJobShow } from "../jobs/api";
import { themeSave } from "../layout/theme-route";
import { attachmentDownload, attachmentRemove } from "../media/attachment";
import { attachmentAdd, photoAdd } from "../media/photo-add";
import { photoAction, photoEdit } from "../media/photo-edit";
import { mediaServe } from "../media/serve";
import { openapi } from "../openapi";
import type { Blobs } from "../platform/blobs";
import { clockFrom } from "../platform/clock";
import { SessionRequest } from "../session/request";
import {
	manageAct,
	manageConfirmDelete,
	manageCreate,
	manageIndex,
	manageNotFound,
} from "../taxonomy/manage-page";
import { UndoTokens } from "../undo/tokens";
import { afterChain, beforeChain, refusalAfterChain } from "./chain";
import { type Ctx, DEFERRED, FILTERS } from "./filters";
import { emptyFormPost, formBody } from "./form";
import { healthHandler } from "./health";
import { isApi, problem } from "./problem";
import { allowedMethods, catchAllRoute, effectiveMethod, matchRoute } from "./route-table";
import { uploadCheckHandler } from "./upload-check";

/** What the router needs from the app's configuration (§11) and its settings row (§5 S1.1). */
export interface RouterConfig {
	/** `PUBLIC_URL`, trailing slash removed; empty when unset. */
	readonly publicUrl: string;
	/** The API's HSTS decision: whether PUBLIC_URL is https. */
	readonly https: boolean;
	readonly hosted: boolean;
	readonly maxUploadMb: number;
	/** The shell's values, read once per request (`src/settings.ts`). */
	readonly page: PageSettings;
	/** The two decisions `/login` prints: `registrationOpen` and `guestBrowsing`. */
	readonly login: {
		readonly registrationOpen: boolean;
		readonly guestBrowsing: boolean;
	};
	/** `SettingsService::signInEnabled()`: `/login` redirects rather than renders when it is off. */
	readonly signInEnabled: boolean;
	/**
	 * `APOTHEKE_CLOCK` (`src/platform/clock.ts`), carried so a handler that prints a *date* — the
	 * export's filename (S5a) — can be pinned by a test the way the PHP app is pinned by `putenv()`.
	 * `index.ts` passes the environment's value, so production reads the same seam it always has.
	 */
	readonly appClock?: string | undefined;
	/**
	 * `SignInPace::deadlineMs`: how long a failed sign-in is padded to. v3's 1000 ms; a test sets 0,
	 * and the default is v3's, so production keeps the timing it had.
	 */
	readonly signInDeadlineMs?: number;
	/**
	 * `uploads.restore_keep_backups` — the `keep` `GET /api/v1/backups` answers (S1, D210). v3's
	 * default of 5 applies when a caller does not pass it, so the number lives in one place.
	 */
	readonly restoreKeepBackups?: number;
	/** The restore upload's three bounds (S3a, D218), from `uploads.restore_*`. */
	readonly restoreChunkKb?: number;
	readonly restoreMaxMb?: number;
	readonly restoreMaxUploads?: number;
	/**
	 * The store `/media/{full|thumb}/{name}` reads (S2.2a). Production leaves it unset and the handler
	 * uses the R2 binding; a spec passes `MemoryBlobs` so `head().uploadedAt` is the second the capture
	 * pinned and the ETag is compared digit for digit instead of by shape — the same kind of seam as
	 * `appClock`.
	 */
	readonly mediaBlobs?: Blobs | undefined;
}

/** A handler may be async: the ones that touch the database are (S1.2). */
type Handler = (ctx: Ctx) => Response | Promise<Response>;

/** `ApiController::notFound()`: the frozen /api 404 (§4 rule 3). */
const apiNotFound: Handler = (ctx) =>
	problem(ctx.path, ctx.config.https, 404, "not_found", "No such API endpoint.");

/** The one honest answer for a route whose controller has not been ported: 501, never a pretend 200. */
const notPorted: Handler = (ctx) => {
	const handler = ctx.route?.handler ?? ctx.catchAll?.handler ?? "";
	return problem(
		ctx.path,
		ctx.config.https,
		501,
		"route.not_implemented",
		`${handler} is not ported yet: S0.5 is the routing skeleton, the controllers are P1/P2.`,
	);
};

/**
 * The nine settings sections whose page, save and reset this Worker answers: the seven plain ones
 * (plan S2.1d-d, D343), `appearance` (S2.1d-e-b, D364) and `items` (S2.1d-e-c, D374). One handler per
 * verb, keyed by the handler
 * name v3's route table gives each row — `show/<section>` for GET|HEAD, `save/<section>` and
 * `reset/<section>` for the two POSTs. The section is closed over rather than parsed out of the
 * route: the generated paths are literals (`settings/general`), so there is no `$1` to read.
 */
const SETTINGS_SECTION_HANDLERS: readonly (readonly [string, Handler])[] = HANDLED_SECTIONS.flatMap(
	(section): (readonly [string, Handler])[] => [
		[`\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::show/${section}`, sectionShow(section)],
		[`\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::save/${section}`, sectionSave(section)],
		[
			`\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::reset/${section}`,
			sectionReset(section),
		],
	],
);

/** `Permissions::NONE` and the API's `public`: a route that answers before a permission check. */
const NO_PERMISSION_NEEDS: readonly string[] = ["none", "public"];

/**
 * P2 S2.2d, D424: the Manage pages — 14 route rows, both kinds, five handlers. The kind is the route's
 * own first segment (`Kind::fromSegment()`), so v3 names one handler per (method, kind) and this
 * registers exactly those strings: `index/locations`, `confirmDelete/categories`, …
 */
const TAXONOMY_HANDLERS: readonly (readonly [string, Handler])[] = ["locations", "categories"].flatMap(
	(segment): (readonly [string, Handler])[] => [
		[`\\Apotheke\\Taxonomy\\Controllers\\ManageController::index/${segment}`, manageIndex],
		[`\\Apotheke\\Taxonomy\\Controllers\\ManageController::create/${segment}`, manageCreate],
		[`\\Apotheke\\Taxonomy\\Controllers\\ManageController::confirmDelete/${segment}/$1`, manageConfirmDelete],
		[`\\Apotheke\\Taxonomy\\Controllers\\ManageController::act/${segment}/$1/$2`, manageAct],
		[`\\Apotheke\\Taxonomy\\Controllers\\ManageController::notFound/${segment}/$1`, manageNotFound],
	],
);

const HANDLERS: ReadonlyMap<string, Handler> = new Map([
	["\\Apotheke\\Core\\Controllers\\ApiController::notFound", apiNotFound],
	// P2, D206: `/api/v1/openapi.json` (`public`, no session, no query) — the document itself, served
	// byte for byte, which is what v3's `ApiController::openapi()` does.
	["\\Apotheke\\Core\\Controllers\\ApiController::openapi", openapi],
	["\\Apotheke\\Core\\Controllers\\ConsentController::accept", consentHandler],
	// P7.3, D545: `/health` (`routes.generated.ts:27`) — v3's JSON document, or the bodiless 500 when
	// the database cannot be reached. It is NOT `/healthz`: that one is the entrypoint's and never
	// touches a database (§11 rule 7).
	["\\Apotheke\\Core\\Controllers\\HealthController::health", healthHandler],
	// P7.3, D547: `/upload/check` (`routes.generated.ts:85`, HEAD `:161`) — the forward-auth probe the
	// FrankenPHP image asks before reading a body over 64 KiB. No session, no body.
	["\\Apotheke\\Core\\Controllers\\UploadCheckController::check", uploadCheckHandler],
	// P1 S1.9, D489: `POST /theme` (`view`) — the menu's Auto / Light / Dark, D475's last orphan.
	// The form is on every page (`html/menu.ts`), and the cookie it sets is what makes the NEXT
	// document render in that theme before first paint.
	["\\Apotheke\\Layout\\Controllers\\ThemeController::save", themeSave],
	["\\Apotheke\\Auth\\Controllers\\SignInController::login", signInHandler],
	// P7.4, D548: `/register` (`routes.generated.ts:43`, HEAD `:119`, POST `:174` and the five verbs
	// `headasget`/`RouteMethod` answer) — v3's page, its four 422s, the 419 and the 429.
	["\\Apotheke\\Auth\\Controllers\\SignInController::register", registerHandler],
	["\\Apotheke\\Auth\\Controllers\\SignInController::logout", logoutHandler],
	["\\Apotheke\\Auth\\Controllers\\ClaimController::claim", claimHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::index", securityPageHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::user", userHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::user/$1", userHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::user/$1/$2", userHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::role", roleHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::role/$1", roleHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::role/$1/delete", roleHandler],
	// S1.8 (D474–D476): the section's settings form, its reset, and `/settings/password` — the three
	// routes the ported page rendered forms for while they answered 501.
	["\\Apotheke\\Auth\\Controllers\\SecurityController::save", securitySaveHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::reset", securityResetHandler],
	["\\Apotheke\\Auth\\Controllers\\SecurityController::password", passwordHandler],
	// S1.4: `/api/v1/session` (public) and `/api/v1/me` (`self`). The write routes keep `public` too —
	// the CSRF rule that guards them is `apicsrf`, not a permission.
	["\\Apotheke\\Auth\\Controllers\\Api\\SessionController::show", apiSessionShow],
	["\\Apotheke\\Auth\\Controllers\\Api\\SessionController::create", apiSessionCreate],
	["\\Apotheke\\Auth\\Controllers\\Api\\SessionController::delete", apiSessionDelete],
	["\\Apotheke\\Auth\\Controllers\\Api\\SessionController::account", apiMe],
	// S1.5: the account page, its password POST and "sign out everywhere" — `self`, the page's own
	// CSRF (`sessioncsrf`, 419), and v3's re-render with `#acct-err` for every refusal.
	["\\Apotheke\\Auth\\Controllers\\AccountController::index", accountHandler],
	["\\Apotheke\\Auth\\Controllers\\AccountController::signOutEverywhere", accountSignOutHandler],
	// P2, D181: `/api/v1/branding` (public) — the name, the colours and the three icon URLs, absolute
	// on the public base. v3's one caller of `PublicBase::absolute()`.
	["\\Apotheke\\Settings\\Controllers\\Api\\BrandingController::show", apiBranding],
	// P2, D191: the three read-only Users & sign-in reads (`users`) — accounts, roles and the sign-in
	// policy. v3's `UsersController::listUsers|listRoles|policy`.
	// P2, D200: the five public branding paths (`none`, no filters) - `/theme.css`, `/labels.css`,
	// `/manifest.webmanifest`, `/favicon.ico` and `/brand/{file}`. v3's `BrandingController`; public
	// because a sign-in page and a home screen need them before anything is signed in
	// (`tests/Modules/Settings/BrandingControllerTest.php:122`, read at `5d65939e^`). HEAD is answered
	// from the same handlers
	// (`headasget` turns HEAD into GET, and the body is dropped on the way out).
	["\\Apotheke\\Settings\\Controllers\\BrandingController::theme", theme],
	["\\Apotheke\\Settings\\Controllers\\BrandingController::labels", labels],
	["\\Apotheke\\Settings\\Controllers\\BrandingController::manifest", manifest],
	["\\Apotheke\\Settings\\Controllers\\BrandingController::favicon", favicon],
	["\\Apotheke\\Settings\\Controllers\\BrandingController::brand/$1", brand],
	// P2 S2.1d-a, D310: `GET|HEAD settings/export.json` (`settings`) — v3's
	// `ControlPanelController::export`, every readable setting as a download.
	["\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::export", settingsExport],
	// P2 S2.1d-e-a, D358: `GET|HEAD settings` `:54`/`:130` (`settings`) — v3's
	// `ControlPanelController::index`, the section list with no toast and no extra.
	["\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::index", controlPanelHome],
	// P2 S2.1d-c, D336: `POST settings/import` `:190`. The `data` section's own page, save and reset
	// are the seven plain sections' (S2.1d-d) and are registered below with them.
	["\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::import", settingsImport],
	// P2 S2.1d-d, D343: the seven plain sections end to end — GET|HEAD `show` and the two POSTs — 26
	// route rows. The four sections whose page needs a reader v4 does not have yet (`appearance`,
	// `items`, `system`, `autofill`) and the home page and logo pair stay 501, and
	// `test/http/settings-sections.spec.ts` proves both sides of that line through the router.
	...SETTINGS_SECTION_HANDLERS,
	// P5 S1, D210: the two stored-backup reads (`backup`) — the list the install keeps and one
	// download. v3's `BackupsController::index|show`; creation and the sweep are S2.
	["\\Apotheke\\Backup\\Controllers\\Api\\BackupsController::index", apiBackups],
	["\\Apotheke\\Backup\\Controllers\\Api\\BackupsController::show/$1", apiBackup],
	// P5 S6b.1, D259/D262: `GET|HEAD backup.zip` (`backup`) — v3's `BackupController::download`, the
	// whole catalogue as a zip. The route rows are `routes.generated.ts:83` and `:159`; the page, its
	// restore POSTs and `backup/restore/check` are S6b.3 and stay 501.
	["\\Apotheke\\Backup\\Controllers\\BackupController::download", backupZip],
	// P2 S2.2a, D402: `GET|HEAD media/(full|thumb)/([^/]+)` (`view`) — v3's `MediaController::serve`,
	// the served copy or the thumbnail, never an original. The two route rows are
	// `routes.generated.ts:33` and `:117`.
	["\\Apotheke\\Media\\Controllers\\MediaController::serve/$1/$2", mediaServe],
	// P2 S2.2b, D412: the list and its overview (`view`) — v3's `ListController::index` and `::stats`,
	// `routes.generated.ts:46`/`:122` and `:47`/`:123`. The JSON arm is the same handler (a fetch),
	// not a second route.
	["\\Apotheke\\Catalog\\Controllers\\ListController::index", listIndex],
	["\\Apotheke\\Catalog\\Controllers\\ListController::stats", listStats],
	// P2 S2.2c, D416: the saved filters (`view` for the page, `edit` for its two POSTs) — v3's
	// `FilterController::index|create|act`, `routes.generated.ts:48`/`:124` and `:179`/`:180`.
	["\\Apotheke\\Catalog\\Controllers\\FilterController::index", filtersIndex],
	["\\Apotheke\\Catalog\\Controllers\\FilterController::create", filtersCreate],
	["\\Apotheke\\Catalog\\Controllers\\FilterController::act/$1/$2", filtersAct],
	// P2 S2.2d, D424: `locations` and `categories` (`view` for the pages, `edit` for the two POSTs) —
	// v3's `ManageController`, `routes.generated.ts:34-41` and `:167-172`.
	...TAXONOMY_HANDLERS,
	// P2 S2.2f, D437: the star and "Clear recently viewed" — v3's `FavouriteController::star` and
	// `::clearRecent`, `routes.generated.ts:181` (`edit`) and `:182` (`view`). The list page's
	// "Recently viewed" strip is the same class's `items()` (`catalog/list-page.ts`).
	["\\Apotheke\\Favourites\\Controllers\\FavouriteController::star/$1", favouriteStar],
	["\\Apotheke\\Favourites\\Controllers\\FavouriteController::clearRecent", favouriteClearRecent],
	// P2 S2.2e-1, D443: `GET|HEAD item/([0-9]+)` (`view`) — v3's `ItemController::show`,
	// Item view; media writes are routed separately below.
	["\\Apotheke\\Catalog\\Controllers\\ItemController::show/$1", itemShow],
	["\\Apotheke\\Stocktake\\Controllers\\StocktakeController::index", stocktakePage],
	["\\Apotheke\\Stocktake\\Controllers\\StocktakeController::take/$1", stocktakePage],
	["\\Apotheke\\Stocktake\\Controllers\\StocktakeController::take/$1/$2", stocktakePage],
	["\\Apotheke\\BulkMerge\\Controllers\\BulkMergeController::bulk", bulk],
	["\\Apotheke\\BulkMerge\\Controllers\\BulkMergeController::mergePage/$1", mergePage],
	["\\Apotheke\\BulkMerge\\Controllers\\BulkMergeController::merge/$1", mergePage],
	["\\Apotheke\\BulkMerge\\Controllers\\BulkMergeController::qty/$1", quantityPage],
	["\\Apotheke\\BulkMerge\\Controllers\\BulkMergeController::duplicate/$1", duplicate],
	["\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::logo", logo],
	["\\Apotheke\\ControlPanel\\Controllers\\ControlPanelController::logoReset", logo],
	["\\Apotheke\\Labels\\Controllers\\LabelsController::index", labelPage],
	["\\Apotheke\\Labels\\Controllers\\LabelsController::item/$1", labelPage],
	["\\Apotheke\\Activity\\Controllers\\ActivityController::index", activityPage],
	["\\Apotheke\\Lending\\Controllers\\LendingController::index", lending],
	["\\Apotheke\\Lending\\Controllers\\LendingController::act/$1/$2", lending],
	["\\Apotheke\\Catalog\\Controllers\\BarcodeController::index", barcodePage],
	["\\Apotheke\\Catalog\\Controllers\\BarcodeController::lookup", lookupBarcode],
	// P2 S2.2e-2, D450: the add and edit forms — `routes.generated.ts:49`/`:125` (`create`) and
	// `:51`/`:127` (`edit`). Both post to `/save`, which answers 501 until `e-3`.
	["\\Apotheke\\Catalog\\Controllers\\ItemController::create", itemCreate],
	["\\Apotheke\\Catalog\\Controllers\\ItemController::edit/$1", itemEdit],
	// P2 S2.2e-3, D460: the save — `routes.generated.ts:183` (`create`, not `edit`: v3's own table,
	// and `RoutePermission::need()`'s `/save` rule picks `edit` when the form posts an id).
	["\\Apotheke\\Catalog\\Controllers\\ItemController::save", itemSave],
	// P2 S2.2e-4, D473: delete and undo — `routes.generated.ts:184` (`delete`) and `:185` (`edit`).
	["\\Apotheke\\Catalog\\Controllers\\ItemController::delete/$1", itemDelete],
	["\\Apotheke\\Catalog\\Controllers\\PhotoController::add/$1", photoAdd],
	["\\Apotheke\\Catalog\\Controllers\\PhotoController::order/$1", photoAction],
	["\\Apotheke\\Catalog\\Controllers\\PhotoController::act/$1/$2/$3", photoAction],
	["\\Apotheke\\Catalog\\Controllers\\PhotoController::editForm/$1/$2", photoEdit],
	["\\Apotheke\\Catalog\\Controllers\\PhotoController::edit/$1/$2", photoEdit],
	["\\Apotheke\\Catalog\\Controllers\\AttachmentController::add/$1", attachmentAdd],
	["\\Apotheke\\Catalog\\Controllers\\AttachmentController::download/$1", attachmentDownload],
	["\\Apotheke\\Catalog\\Controllers\\AttachmentController::remove/$1/$2", attachmentRemove],
	["\\Apotheke\\Catalog\\Controllers\\ItemController::undoAction", itemUndo],
	// P5 S6b.3, D275: the page, its two POSTs and the upload check (`backup-or-restore`, `restore`,
	// `none`). The restore form is the API's own upload and confirm, in process (D261).
	["\\Apotheke\\Backup\\Controllers\\BackupController::index", backupPageHandler],
	["\\Apotheke\\Backup\\Controllers\\BackupController::upload", backupUpload],
	["\\Apotheke\\Backup\\Controllers\\BackupController::confirm", backupConfirm],
	["\\Apotheke\\Backup\\Controllers\\BackupController::check", backupCheck],
	// P5 S3a/S3b/S4, D218/D223/D228: all six of the restore upload's routes (`restore`) — the four
	// bookkeeping ones, `finish` (the dry run) and `confirm`, which on this database always answers 202
	// and queues the job (D228).
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::create", apiRestoreCreate],
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::show/$1", apiRestoreShow],
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::chunk/$1/$2", apiRestoreChunk],
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::finish/$1", apiRestoreFinish],
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::confirm/$1", apiRestoreConfirm],
	["\\Apotheke\\Backup\\Controllers\\Api\\RestoresController::delete/$1", apiRestoreDelete],
	// P5 S6a, D241/D246: the 202's `Location` answered (`view`) — v3's `JobsController::show`, which
	// reconciles the row before it shows it and collapses four causes into one 404.
	["\\Apotheke\\Auth\\Controllers\\Api\\JobsController::show/$1", apiJobShow],
	// P5 S5a, D248: `GET|HEAD export.csv` (`export`) — v3's `ImportController::export`, the CSV
	// streamed a page at a time. Both route rows share this handler string, so one entry answers both.
	["\\Apotheke\\ImportExport\\Controllers\\ImportController::export", exportCsv],
	// P5 S5c-1, D496: the CSV import's web seam — the nine rows of `GET|HEAD|POST /import`,
	// `/import/{id}` and `/import/{id}/(preview|commit)` (`routes.generated.ts:78-80`, `:154-156`,
	// `:237-239`). All three handler strings are v3's `ImportController`, and `HEAD` is answered from
	// the `GET` handler by `headasget`. `POST api/v1/imports/{id}/commit` (`:244`) is S5c-2 (below).
	["\\Apotheke\\ImportExport\\Controllers\\ImportController::index", importIndex],
	["\\Apotheke\\ImportExport\\Controllers\\ImportController::import/$1", importPage],
	["\\Apotheke\\ImportExport\\Controllers\\ImportController::import/$1/$2", importPage],
	// P5 S5b, D255: the CSV API's three reads and its upload (`import`) — v3's
	// `ImportsController::create|show|preview`.
	["\\Apotheke\\ImportExport\\Controllers\\Api\\ImportsController::create", apiImportCreate],
	["\\Apotheke\\ImportExport\\Controllers\\Api\\ImportsController::show/$1", apiImportShow],
	["\\Apotheke\\ImportExport\\Controllers\\Api\\ImportsController::preview/$1", apiImportPreview],
	// P5 S5c-2, D508: `POST api/v1/imports/{id}/commit` (`:244`) — 202 and the job's `Location`.
	// With it no import row answers 501.
	["\\Apotheke\\ImportExport\\Controllers\\Api\\ImportsController::commit/$1", apiImportCommit],
	// S2.1e: the settings read — `GET /api/v1/settings` and the ten `GET /api/v1/settings/{section}`
	// rows. The section is closed over, as the Control Panel's handlers are: the generated paths are
	// literals (`settings/general`), so there is no `$1` to read. A section outside the ten has no
	// route at all, and the generated table's `api` catch-all answers it with the API's own 404.
	["\\Apotheke\\ControlPanel\\Controllers\\Api\\SettingsController::index", apiSettingsIndex],
	...API_SECTIONS.map((section): readonly [string, Handler] => [
		`\\Apotheke\\ControlPanel\\Controllers\\Api\\SettingsController::show/${section}`,
		apiSettingsShow(section),
	]),
	["\\Apotheke\\Auth\\Controllers\\Api\\UsersController::listUsers", apiUsers],
	["\\Apotheke\\Auth\\Controllers\\Api\\UsersController::listRoles", apiRoles],
	["\\Apotheke\\Auth\\Controllers\\Api\\UsersController::policy", apiSecurity],
]);

/**
 * CI4's session cache limiter, which is not a filter and runs on every answer: `Pragma: no-cache`
 * and `Expires: Thu, 19 Nov 1981 08:52:00 GMT` ride with any request that HAS a session — loaded,
 * or started because something minted the token — and with nothing else.
 *
 * That is measured, not assumed (S1.9): across v3's ten captures every session-carrying answer has
 * both, `php-theme.json:signedOutNotFound` (a visitor with consent who never touched a session) has
 * neither, `signedOutLogin` (the same visitor, a page that mints a token) has both, and the
 * bodiless `303 /login` refusals of a session-less request have neither. v4 sent them nowhere until
 * S1.9, and `themeAuto`'s header set is what found it.
 *
 * It is applied here rather than in `index.ts` because CI4 runs it for the refusal path too, which
 * a global after filter would skip, and because `REQUIRED_AFTER` is a copy of PHP's list that
 * `chain.spec.ts` compares with the fixture — a v4-only name in it would misstate the chain.
 *
 * A handler that set the two itself (`redirectTo()`, `/media`, `POST /theme`) gets the same values
 * again; `Headers.set` keeps one.
 */
const sessionLimiter = (ctx: Ctx, response: Response): Response => {
	if (!ctx.session.loaded) {
		return response;
	}
	if (response.headers.get("pragma") === "no-cache" && response.headers.get("expires") !== null) {
		return response;
	}
	const headers = new Headers(response.headers);
	headers.set("Pragma", "no-cache");
	headers.set("Expires", "Thu, 19 Nov 1981 08:52:00 GMT");
	return new Response(response.body, { status: response.status, headers });
};

const runAfter = (ctx: Ctx, response: Response, names: readonly string[]): Response => {
	let out = response;
	for (const name of names) {
		const filter = FILTERS[name];
		if (filter === undefined) {
			throw new Error(`unknown after filter: ${name}`);
		}
		ctx.trace.push(`after:${name}`);
		out = filter.after?.(ctx, out) ?? out;
	}
	return sessionLimiter(ctx, out);
};

/**
 * Whether a route's handler is ported (S1.9, D490): `docs/router.md` makes claims of the form "this
 * route still answers 501", and `test/docs/router-doc.spec.ts` resolves each one against this map so
 * a sentence cannot outlive the 501 it describes. Exported rather than re-listed: a second copy of
 * the handler names would be the thing that drifts.
 */
export const isHandlerRegistered = (name: string): boolean => HANDLERS.has(name);

/** Everything one request produced: the answer, the filters that ran, and the ones that deferred. */
export interface RoutedResponse {
	readonly response: Response;
	/** Filter names in the order they ran; after filters are prefixed `after:`. */
	readonly trace: readonly string[];
	/** Filters that declared their PHP behaviour deferred on this request. */
	readonly deferred: readonly string[];
}

/**
 * Answers a request that is past the installation's readiness gate. `/healthz` and `/readyz` are
 * answered before this, in `index.ts`, and keep the semantics they have had since S0.3 (D14).
 */
export const handleRoute = async (
	request: Request,
	config: RouterConfig,
	session: SessionRequest,
): Promise<Response> => (await routeRequest(request, config, session)).response;

/** `handleRoute`, plus what the order test needs to see: the chain that actually ran. */
export const routeRequest = async (
	request: Request,
	config: RouterConfig,
	session?: SessionRequest,
): Promise<RoutedResponse> => {
	const url = new URL(request.url);
	const path = url.pathname === "" ? "/" : url.pathname;
	const method = effectiveMethod(request.method);
	const route = matchRoute(method, path);
	const catchAll = route === null ? catchAllRoute(method, path) : null;
	const ctx: Ctx = createContext(request, config, session);
	// The permission filter cannot await, so the actor it judges is resolved here, once — the same
	// place `index.ts` loads the session. A read that fails leaves `actor` null and the filter
	// refuses, which is the fail-closed answer for a check that could not be made.
	const need = route?.permission ?? null;
	if (need !== null && !NO_PERMISSION_NEEDS.includes(need)) {
		try {
			ctx.actor = await resolveActor(ctx.session.sql, ctx.session.identity, {
				signInEnabled: config.signInEnabled,
				guestBrowsing: config.login.guestBrowsing,
			});
		} catch {
			ctx.actor = null;
		}
	}

	// `Page::undoBar()`'s data (D470): the shell prints it on every page, and resolving it is a read, so
	// it happens here — once per request, and only when the query carries `?undo=`. v3's layout closure
	// reads `$_GET['undo']` lazily, so a request without the parameter never reads `undo_tokens`.
	const undoParam = url.searchParams.get("undo");
	if (undoParam !== null && undoParam !== "") {
		const stamp = clockFrom(config.appClock).stamp();
		ctx.undoBar = await new UndoTokens(ctx.session.sql, 0, stamp).bar(undoParam);
	}

	// `sessioncsrf` and `formfields` are decisions a filter must take, and a filter cannot await: the
	// body is parsed here, once, for the unsafe requests whose chain reads it — the token, and the
	// fields a write sent as lists (a list where a value belongs is a 422, not a value).
	const chain = beforeChain(path);
	if (ctx.post.size === 0 && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
		if (chain.includes("sessioncsrf") || chain.includes("formfields")) {
			const body = await formBody(request.clone());
			ctx.post = body.post;
			ctx.uploads = body.files;
			for (const [name, file] of body.files) {
				ctx.files.set(name, file);
			}
		}
	}

	for (const name of chain) {
		const filter = FILTERS[name];
		if (filter === undefined) {
			throw new Error(`unknown before filter: ${name}`);
		}
		ctx.trace.push(name);
		if (filter.deferred !== undefined) {
			ctx.deferred.add(name);
		}
		const refusal = filter.before?.(ctx) ?? null;
		if (refusal !== null) {
			return {
				response: runAfter(ctx, refusal, refusalAfterChain()),
				trace: ctx.trace,
				deferred: [...ctx.deferred].sort(),
			};
		}
	}

	const handler = HANDLERS.get(route?.handler ?? catchAll?.handler ?? "") ?? notPorted;
	let answer: Response;
	try {
		answer = await handler(ctx);
	} catch (error) {
		if (!(error instanceof QuotaExceeded)) throw error;
		answer = isApi(ctx.path)
			? problem(ctx.path, ctx.config.https, 422, "validation.failed", error.message)
			: refused(ctx, error.status, error.message);
	}
	const answered = runAfter(ctx, answer, afterChain(path));
	// `HEAD` is answered from the GET route (`headasget`, which is why `effectiveMethod` maps it) and its
	// answer has no body, while its headers are the GET's — that is what a web server does, and what v3
	// answered: `HEAD /labels.css` is 200, `text/css`, empty (`tests/Unit/Ci4BrandingHttpTest.php:467`).
	// Stripping it here rather than in a handler is deliberate: every route that answers HEAD gets the
	// rule, and none of them has to remember it.
	const response =
		ctx.rawMethod === "HEAD"
			? new Response(null, { status: answered.status, headers: answered.headers })
			: answered;
	return { response, trace: ctx.trace, deferred: [...ctx.deferred].sort() };
};

/** The context a filter sees, for a test that exercises one filter on its own. */
export const createContext = (request: Request, config: RouterConfig, session?: SessionRequest): Ctx => {
	const carried = session ?? SessionRequest.detached(request, config.https);
	const url = new URL(request.url);
	const path = url.pathname === "" ? "/" : url.pathname;
	const method = effectiveMethod(request.method);
	const route = matchRoute(method, path);
	return {
		request,
		url,
		rawMethod: request.method.toUpperCase(),
		method,
		path,
		route,
		catchAll: route === null ? catchAllRoute(method, path) : null,
		allow: route === null ? allowedMethods(path) : [],
		config,
		baseUrl: "",
		session: carried,
		identity: carried.identity,
		actor: null,
		post: emptyFormPost(),
		files: new Map<string, File>(),
		trace: [],
		deferred: new Set<string>(),
		undoBar: null,
	};
};

/** The filters that declared themselves deferred, by name — for a test or a diagnostic. */
export const deferredFilters = (): readonly string[] => Object.keys(DEFERRED).sort();
