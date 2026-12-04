// Citations (D168/D172): the `modules/` paths below are read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// The brand store (plan §5 Phase 2, D200): where an uploaded logo and the icons generated from it live.
// v3 has an interface (`modules/Settings/BrandStore.php`) with a local-disk implementation and a
// comment that says "an object store such as R2 in the Cloudflare phase" — that store already exists in
// v4 as the `Blobs` port (`src/platform/blobs.ts`, the `installations/<installation>/` prefix applied
// once), so this is the same eight names over the same object store, under `brand/`, and an existing
// bucket needs no migration.
//
// One writer, and it removes rather than adds: `clear()`, which `resetSection('appearance')` calls
// (`SettingsService.php:360-364`) and which is the whole of "Use the default Apotheke logo" on that
// page. Uploads are still `LogoInstaller`'s (`modules/Settings/Branding/LogoInstaller.php`), which
// generates the six PNGs from a raster logo with Imagick; v4 has no image decoder, so
// `LocalBrandStoreTest` (3 methods) and `LogoInstallerTest` (4 + 1 provider) stay `scheduled` with that
// written reason, and nothing here can write a brand file.
//
// `version()` is the one caller that needs a file's age: v3's cache buster is
// `substr(md5(modifiedAt . size . icon_background), 0, 8)`, `'0'` when the file is missing. That is why
// `Blobs` gained `head()` — R2's `head()` and the disk adapter's stat give both numbers in one call,
// where `get()` would download a 13 KB PNG to hash its timestamp.

import { md5 } from "../html/md5";
import type { Blobs } from "../platform/blobs";

/** `BrandStore::FILES`: the eight names that exist, and the type each is served as. */
export const BRAND_FILES: Readonly<Record<string, string>> = {
	"logo.svg": "image/svg+xml",
	"logo.png": "image/png",
	"icon-32.png": "image/png",
	"icon-180.png": "image/png",
	"icon-192.png": "image/png",
	"icon-512.png": "image/png",
	"icon-maskable-512.png": "image/png",
	"favicon.ico": "image/vnd.microsoft.icon",
};

/** `LocalBrandStore::key()`: the layout under the installation's prefix. */
const key = (name: string): string => `brand/${name}`;

/** A brand file's size and last change, from `Blobs::head()`. */
export interface BrandHead {
	/** Bytes, as stored. */
	readonly size: number;
	/** Last change in Unix **seconds** — the unit `version()` hashes, and `R2Object.uploaded` is ms. */
	readonly uploadedAt: number;
}

/** The brand store: v3's eight names, read through the `Blobs` port. */
export class BrandStore {
	constructor(private readonly blobs: Blobs) {}

	/** `BrandStore::has()`: the file is there. The name is checked against `FILES` first. */
	async has(name: string): Promise<boolean> {
		if (BRAND_FILES[name] === undefined) {
			return false;
		}
		return (await this.head(name)) !== null;
	}

	/** `BrandStore::read()`: the bytes, or null when the file is missing or the name is not allowed. */
	async read(name: string): Promise<ArrayBuffer | null> {
		if (BRAND_FILES[name] === undefined) {
			return null;
		}
		return this.blobs.get(key(name));
	}

	/** `BrandStore::size()` + `::modifiedAt()`, in the one call `version()` needs. */
	async head(name: string): Promise<BrandHead | null> {
		if (BRAND_FILES[name] === undefined) {
			return null;
		}
		return this.blobs.head(key(name));
	}

	/**
	 * `BrandStore::clear()` / `LocalBrandStore::clear()`: remove every brand file, one name at a time
	 * from `FILES` and never from a directory listing. Answers nothing, as v3's does: the caller (a
	 * reset) has already decided that no logo is stored, and a file that fails to delete is the
	 * storage's error, not a value this can report.
	 */
	async clear(): Promise<void> {
		for (const name of Object.keys(BRAND_FILES)) {
			await this.blobs.delete(key(name));
		}
	}

	/**
	 * `Branding::version()`: the `?v=` on a brand file's URL. The name it hashes is the *logo*'s, not
	 * the icon's — `logo.svg` or `logo.png`, or `logo.none` when no logo is set, which is never a stored
	 * name and therefore always `'0'`. Every brand URL on one page carries the same buster, so changing
	 * the logo invalidates the icons with it.
	 */
	async version(logo: string, iconBackground: string): Promise<string> {
		const name = `logo.${logo === "" ? "none" : logo}`;
		const head = await this.head(name);
		if (head === null) {
			return "0";
		}
		return md5(`${head.uploadedAt}${head.size}${iconBackground}`).slice(0, 8);
	}
}
