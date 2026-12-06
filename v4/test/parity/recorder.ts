// The differential recorder (plan §5 P7.2, D540): v3's `tests/parity/recorder.php` at `5d65939e^`
// ported as the port's **third** target. The other two are the golden pages (`php-html.json`,
// `php-list.json`, … — what one page renders) and the API contract (`php-api.json` — what one route
// answers); this one is a *sequence*: the same steps run against PHP and against v4, and the two
// snapshots differenced. A page fixture says "this screen is v3's"; the recorder says "this session
// is v3's", which is a different claim and the one a cutover is judged on.
//
// What is ported verbatim from `recorder.php`, because a recorder that quietly redefines its own
// comparison records nothing:
//
//   * `parity_allowlist_load()`'s parser and its refusals — a line it cannot read is an error, the
//     version must be 1, and the ids must be exactly the four approved quirks in order. The file
//     (`allowlist.yml`) is v3's bytes, copied.
//   * `parity_normalize_html()`: a CSRF token in a meta tag or a hidden input becomes `CSRF`.
//   * `parity_headers()`: `date`, `host`, `set-cookie` and `content-length` are dropped and the rest
//     sorted by name.
//   * `parity_diff()`: a recursive walk over the union of keys, each leaf `{left, right}` with any
//     string truncated at 180 characters and an ellipsis.
//   * `parity_capture()`'s step list and its three preconditions (the install answers 200, `/healthz`
//     is 200 `ok`, the save answers 303 and the export afterwards carries `Parity Store`).
//
// Two of v3's snapshot fields are NOT captured, and the omission is named rather than implied:
//
//   * `files` — `parity_files()` walks the PHP data directory and records each file's mode. v4 has no
//     data directory; its durable state is the Durable Object's database and R2, and those are already
//     pinned by `schema-parity.spec.ts`, `seed-parity.spec.ts` and the backup fixtures.
//   * `db` — `parity_db_dump()` dumps the PHP SQLite file table by table. The same durable state, the
//     same reason, and `php-schema-dump.php` already compares it table for table.
//
// So the recorder compares what crosses the wire, which is what "the same steps run against both"
// can mean without dragging one implementation's storage layout into the other's.

/** The four quirk ids v3's allowlist may hold, in its order. Anything else is refused. */
export const REQUIRED_IDS: readonly string[] = ["N-2", "QA L-2", "N-4", "I-3"];

export interface AllowlistEntry {
	readonly id: string;
	readonly behaviour: string;
	readonly expect: string;
}

/** `parity_allowlist_load()`: v3's line parser, its refusals and its order check. */
export const loadAllowlist = (text: string): readonly AllowlistEntry[] => {
	const entries: AllowlistEntry[] = [];
	let current: { id: string; behaviour: string; expect: string } | null = null;
	let version: number | null = null;

	text.split("\n").forEach((line, index) => {
		const lineNo = index + 1;
		if (line === "" || line.trimStart().startsWith("#")) {
			return;
		}
		const versionMatch = /^version:\s*(\d+)\s*$/.exec(line);
		if (versionMatch !== null) {
			version = Number(versionMatch[1]);
			return;
		}
		if (line === "entries:") {
			return;
		}
		const idMatch = /^ {2}- id:\s*(.+)$/.exec(line);
		if (idMatch !== null) {
			if (current !== null) {
				entries.push(entryOf(current));
			}
			current = { behaviour: "", expect: "", id: (idMatch[1] ?? "").trim() };
			return;
		}
		const fieldMatch = /^ {4}(behaviour|expect):\s*(.*)$/.exec(line);
		if (current !== null && fieldMatch !== null) {
			const key = fieldMatch[1] === "behaviour" ? "behaviour" : "expect";
			current[key] = fieldMatch[2] ?? "";
			return;
		}
		throw new Error(`allowlist line ${lineNo}: unreadable line`);
	});
	if (current !== null) {
		entries.push(entryOf(current));
	}
	if (version !== 1) {
		throw new Error("allowlist version must be 1");
	}
	const ids = entries.map((entry) => entry.id);
	for (const id of REQUIRED_IDS) {
		if (!ids.includes(id)) {
			throw new Error(`allowlist is missing ${id}`);
		}
	}
	if (ids.length !== REQUIRED_IDS.length || ids.some((id, i) => id !== REQUIRED_IDS[i])) {
		throw new Error("allowlist has entries beyond the approved quirks");
	}

	return entries;
};

/** `parity_allowlist_entry()`: all three fields present and non-empty. */
const entryOf = (entry: { id: string; behaviour: string; expect: string }): AllowlistEntry => {
	for (const key of ["id", "behaviour", "expect"] as const) {
		if (entry[key] === "") {
			throw new Error(`allowlist entry missing ${key}`);
		}
	}

	return entry;
};

/**
 * `parity_normalize_html()`: a CSRF token, wherever a page prints one, becomes `CSRF`. A token in the
 * meta tag (`content=`) and one in a form's hidden input (`value=`) are the two places v3's own pages
 * put it, and the recorder replaces both — anything else is compared as it came.
 */
export const normalizeHtml = (html: string): string =>
	html
		.replace(/(name="csrf" content=")[a-f0-9]+(")/g, "$1CSRF$2")
		.replace(/(name="csrf" value=")[a-f0-9]+(")/g, "$1CSRF$2");

/**
 * The headers the *web server* sends and no application can: PHP's development server puts
 * `connection: close` and `x-powered-by: PHP/8.4.4` on every answer it relays, and v4 has no web
 * server in front of it. v3's own comparison never met them because both its sides were PHP; they are
 * named here rather than silently kept out of the recorded snapshot, because a header that is dropped
 * without a reason is a difference nobody can see.
 */
export const TRANSPORT_HEADERS: readonly string[] = ["connection", "x-powered-by"];

/** An answer with the transport's own headers removed, ready to be diffed against another runtime's. */
export const withoutTransport = (
	headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (!TRANSPORT_HEADERS.includes(name)) {
			kept[name] = value;
		}
	}

	return kept;
};

/** `parity_headers()`: the four headers no answer can repeat, dropped; the rest sorted by name. */
export const parityHeaders = (
	headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
	const kept: Record<string, string> = {};
	for (const name of Object.keys(headers).sort()) {
		if (["date", "host", "set-cookie", "content-length"].includes(name)) {
			continue;
		}
		kept[name] = headers[name] as string;
	}

	return kept;
};

export interface Difference {
	readonly left: unknown;
	readonly right: unknown;
}

const show = (value: unknown): unknown => {
	if (typeof value !== "string" || value.length <= 180) {
		return value;
	}

	return `${value.slice(0, 180)}…`;
};

/**
 * `parity_diff()`: empty only when the two snapshots are equal. Every difference carries both sides,
 * at the key path that differs, so a report names `settings.export_after.settings.app_name` rather
 * than "the snapshots differ".
 */
export const diff = (left: unknown, right: unknown, path = ""): Readonly<Record<string, Difference>> => {
	if (left === right) {
		return {};
	}
	if (isRecord(left) && isRecord(right)) {
		const out: Record<string, Difference> = {};
		const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
		for (const key of keys) {
			const child = path === "" ? String(key) : `${path}.${String(key)}`;
			Object.assign(out, diff(left[key], right[key], child));
		}

		return out;
	}

	return { [path]: { left: show(left), right: show(right) } };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** One HTTP answer, as the recorder keeps it. */
export interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

/** What a capture asks with: a method, a path and an optional urlencoded form. */
export type Ask = (method: string, path: string, form?: Readonly<Record<string, string>>) => Promise<Answer>;

/** The recorded sequence's snapshot, in v3's shape minus `files` and `db` (see the header). */
export interface Snapshot {
	readonly install: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly html: string;
	};
	readonly healthz: {
		readonly status: number;
		readonly body: string;
		readonly version: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly health_status: number;
		readonly health_json: unknown;
		readonly health_headers: Readonly<Record<string, string>>;
	};
	readonly settings: {
		readonly export_before: {
			readonly status: number;
			readonly headers: Readonly<Record<string, string>>;
			readonly json: unknown;
		};
		readonly save_status: number;
		readonly save_location: string;
		readonly export_after: {
			readonly status: number;
			readonly headers: Readonly<Record<string, string>>;
			readonly json: unknown;
		};
		readonly page_status: number;
		readonly page_html: string;
		readonly page_headers: Readonly<Record<string, string>>;
	};
}

const json = (body: string): unknown => {
	try {
		return JSON.parse(body);
	} catch {
		return null;
	}
};

const exportOf = (
	answer: Answer,
): { status: number; headers: Readonly<Record<string, string>>; json: unknown } => ({
	status: answer.status,
	headers: parityHeaders(answer.headers),
	json: json(answer.body),
});

/** The CSRF token a page prints, from the meta tag v3's shell and its forms both carry. */
export const csrfOf = (html: string): string => {
	const meta = /name="csrf" content="([a-f0-9]+)"/.exec(html);
	if (meta !== null) {
		return meta[1] ?? "";
	}
	const input = /name="csrf" value="([a-f0-9]+)"/.exec(html);

	return input?.[1] ?? "";
};

/**
 * `parity_capture()`: v3's steps, in v3's order, with v3's three preconditions. `ask` is whatever
 * carries the session — the PHP server over HTTP on the capture side, v4's own request path in the
 * case — so both sides run the same code here.
 */
export const capture = async (
	ask: Ask,
	csrf: () => Promise<string>,
	options: { readonly up?: (answer: Answer) => boolean } = {},
): Promise<Snapshot> => {
	// v3's precondition: the probe answers 200 `ok`. It is a parameter because the probe is the one
	// step whose *shape* is v4's own (see `V4_DIVERGENCES`): what must hold on both sides is that the
	// probe says the process is up and nothing more, not that it spells it the same way.
	const up = options.up ?? ((answer: Answer): boolean => answer.status === 200 && answer.body === "ok");
	const home = await ask("GET", "/");
	const healthz = await ask("GET", "/healthz");
	const health = await ask("GET", "/health");
	const exportBefore = await ask("GET", "/settings/export.json");
	if (home.status !== 200) {
		throw new Error(`install status ${home.status}`);
	}
	if (!up(healthz)) {
		throw new Error(`healthz ${healthz.status} ${healthz.body}`);
	}
	const installed = {
		status: home.status,
		headers: parityHeaders(home.headers),
		html: normalizeHtml(home.body),
	};
	const save = await ask("POST", "/settings/general", {
		csrf: await csrf(),
		app_name: "Parity Store",
		app_tagline: "the storehouse for your stuff",
		public_url: "http://catalog.example/",
	});
	if (save.status !== 303) {
		throw new Error(`settings save status ${save.status} ${save.body.slice(0, 180)}`);
	}
	const exportAfter = await ask("GET", "/settings/export.json");
	const after = json(exportAfter.body) as { settings?: { app_name?: unknown } } | null;
	if (after?.settings?.app_name !== "Parity Store") {
		throw new Error("settings were not saved");
	}
	const page = await ask("GET", "/settings/general?done=saved");

	return {
		install: installed,
		healthz: {
			status: healthz.status,
			body: healthz.body,
			version: healthz.headers["x-apotheke-version"] ?? "",
			headers: parityHeaders(healthz.headers),
			health_status: health.status,
			health_json: json(health.body),
			health_headers: parityHeaders(health.headers),
		},
		settings: {
			export_before: exportOf(exportBefore),
			save_status: save.status,
			save_location: save.headers.location ?? "",
			export_after: exportOf(exportAfter),
			page_status: page.status,
			page_html: normalizeHtml(page.body),
			page_headers: parityHeaders(page.headers),
		},
	};
};

/** `parity_core_pair()`'s six picked headers: the ones a page's security depends on. */
const CORE_HEADERS = [
	"content-type",
	"x-apotheke-version",
	"x-content-type-options",
	"x-frame-options",
	"referrer-policy",
	"content-security-policy",
];

export interface CoreSnapshot {
	readonly healthz: {
		readonly status: number;
		readonly body: string;
		readonly headers: Readonly<Record<string, string>>;
	};
	readonly health: {
		readonly status: number;
		readonly body: string;
		readonly headers: Readonly<Record<string, string>>;
	};
	readonly originals: Readonly<
		Record<string, { readonly status: number; readonly body: string; readonly type: string }>
	>;
}

/**
 * `parity_core_capture()`: the bare probes and the three case spellings of an original's URL. v3's
 * core pair compared legacy against CI4, and the three spellings exist because the file is served by
 * a case-insensitive lookup on one runtime and a case-sensitive directory on the other; v4 answers all
 * three through one route, so what is pinned is the answer, not the filesystem.
 */
export const coreCapture = async (ask: Ask): Promise<CoreSnapshot> => {
	const healthz = await ask("GET", "/healthz");
	const health = await ask("GET", "/health");
	const pick = (headers: Readonly<Record<string, string>>): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const name of CORE_HEADERS) {
			out[name] = headers[name] ?? "";
		}

		return out;
	};
	const originals: Record<string, { status: number; body: string; type: string }> = {};
	for (const path of ["/originals/guess.jpg", "/Originals/guess.jpg", "/ORIGINALS/guess.jpg"]) {
		const answer = await ask("GET", path);
		originals[path] = {
			status: answer.status,
			body: answer.body,
			type: answer.headers["content-type"] ?? "",
		};
	}

	return {
		healthz: { status: healthz.status, body: healthz.body, headers: pick(healthz.headers) },
		health: { status: health.status, body: health.body, headers: pick(health.headers) },
		originals,
	};
};
