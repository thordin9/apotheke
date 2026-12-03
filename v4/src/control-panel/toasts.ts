// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The toasts (plan §5 Phase 2 S2.1d-b): `modules/Auth/Controllers/SecurityController.php:36-43`, the
// nineteen sentences a `?done=` / `?saved=` / `?reset=` / `?restored=` redirect prints above the page.
//
// The table lives on the controller in v3 and is read by every settings route — the control panel's
// save/reset/logo as much as the security page's — so it is its own module here rather than a private
// constant of one of them. It is data, not markup: `settings-view.ts` prints whatever sentence it is
// handed, and `test/html/settings-data.spec.ts` pins the table's length and one entry's exact text.
//
// Two spelling facts the table carries, and the test names them: `saved` is `Settings saved` with no
// full stop, while its two token variants end theirs — v3 is not consistent, so the port is not.

/** `SecurityController::TOASTS`, in the controller's own order. */
export const TOASTS: Readonly<Record<string, string>> = {
	saved: "Settings saved",
	reset: "Section reset to defaults",
	logo: "Logo updated",
	"logo-reset": "Default logo restored",
	pw: "Password saved",
	"pw-off": "Sign-in turned off",
	"user-added": "User added",
	"user-role": "Role changed",
	"user-pw": "Password set",
	"user-renamed": "User renamed",
	"user-deleted": "User deleted",
	"user-approved": "Account approved",
	"token-saved": "Token saved",
	"token-cleared": "Token cleared",
	"saved-token-cleared":
		"Settings saved. The token was cleared because the service address changed: enter it again.",
	"reset-token-cleared":
		"Section reset to defaults. The token was cleared because the service address changed: enter it again.",
	"role-added": "Role added",
	"role-saved": "Role saved",
	"role-deleted": "Role deleted",
};
