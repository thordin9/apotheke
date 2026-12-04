// Citations (D168/D172): the `modules/` path below is read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// The two facts the System page prints that describe the build rather than the installation (plan §5
// S2.1d-e-d, D387): the application's version and the runtime's compatibility date.
//
// v3 reads the version out of the repository's `VERSION` file at request time (`Version::current()`
// `:12-20`, `modules/Core/Libraries/Version.php`, with its `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`
// pattern and its `0.0.0` fallback). A Worker has no repository, so the value is baked here, and a
// test — not a generated file — is the gate that keeps it equal to `VERSION`: `test/http/
// settings-system.spec.ts` reads the file through Vite's `?raw`, applies v3's own pattern, and fails
// on drift (D387).
//
// `COMPATIBILITY_DATE` and `COMPATIBILITY_FLAGS` are `v4/wrangler.jsonc`'s, and the same spec reads
// that file: the page says what the Worker runs on, so the constant must be the deployed one and not
// a copy that drifted.

/** The tree's `VERSION` (`4.0.0-dev`), as `Version::current()` would read it. */
export const APP_VERSION = "4.0.0-dev";

/** `compatibility_date` in `v4/wrangler.jsonc`, printed as the runtime's date. */
export const COMPATIBILITY_DATE = "2026-10-29";

/** `compatibility_flags` in `v4/wrangler.jsonc`: what the runtime turns on for this Worker. */
export const COMPATIBILITY_FLAGS: readonly string[] = ["nodejs_compat"];
