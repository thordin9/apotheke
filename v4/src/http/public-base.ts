// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `PublicBase::absolute()` (`modules/Core/Http/PublicBase.php`), the one function v4 kept from v3's
// base-URL layer (D181). v4 renders every link root-relative — no `base_url()`, no `site_url()`, no
// `current_url()` — so the only caller left is `/api/v1/branding`, which must answer absolute icon
// URLs for a client that may not be on the same host (a phone's home-screen install).
//
// What it is *not*: a base-URL layer. `PublicBase::apply()` (which wrote `Config\App::$baseURL` and
// the request URI) has no v4 subject beyond the `publicbase` filter's `ctx.baseUrl`, and the eight
// `PublicBaseTest::testAbsoluteUsesTheOriginOfTheBase` data rows are the whole of this behaviour.

/** `PublicBase::DEFAULT_PORTS`: the port a base may leave out. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = { http: 80, https: 443 };

/** The base's origin, or null where PHP's `parse_url()` finds no scheme and host. */
const origin = (base: string): string | null => {
	const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/.exec(base);
	if (match === null) {
		// `parse_url('pantry.example/')` has a path and no scheme: a base that is not a URL.
		return null;
	}
	const scheme = (match[1] ?? "").toLowerCase();
	// `user:pass@host` — `parse_url()`'s `host` is what follows the last `@`.
	const authority = (match[2] ?? "").slice((match[2] ?? "").lastIndexOf("@") + 1);
	const at = authority.startsWith("[") ? authority.indexOf("]") : -1;
	const hostAt = at === -1 ? authority.search(/:/) : authority.indexOf(":", at);
	const host = hostAt === -1 ? authority : authority.slice(0, hostAt);
	const portText = hostAt === -1 ? "" : authority.slice(hostAt + 1);
	if (host === "") {
		return null;
	}
	// `parse_url()` omits a port equal to the scheme's default — `https://x:443` is `https://x`.
	const port = /^\d{1,5}$/.test(portText) && Number(portText) !== DEFAULT_PORTS[scheme] ? `:${portText}` : "";
	const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	return `${scheme}://${bracketed}${port}`;
};

/**
 * `$path` as an absolute URL on the origin (scheme, host and port) of `$base`. Anything that is not a
 * root-relative path is returned as it is: an absolute URL, a protocol-relative one, and a bare word.
 * A base with no origin returns the path untouched, which is v3's answer for an install whose base
 * never resolved.
 */
export const absolute = (base: string, path: string): string => {
	if (!path.startsWith("/") || path.startsWith("//")) {
		return path;
	}
	const at = origin(base);
	return at === null ? path : at + path;
};
