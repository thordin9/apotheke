// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The safe Markdown subset for item notes (plan §5 S2.2e-1): `modules/Notes/MarkdownRenderer.php`,
// 198 lines — `render()` `:29-85`, `flushPara()` `:92-99`, `flushList()` `:106-114`,
// `flushQuote()` `:121-128`, `flushAll()` `:136-142`, `plain()` `:145-148`, `inline()` `:151-181`,
// `emphasis()` `:183-193`, `link()` `:195-200` and `h()` `:202-205` — ported so the item page's
// `<div class="notes md">` is byte-identical.
//
// Everything is escaped first; only these constructs produce markup: `#`/`##`/`###` headings (printed
// as h3–h5, because the item name is the page's h2), paragraphs and `<br>`, `-`/`*`/`+` and `1.` lists,
// `>` quotes, ``` fences ```, `` `code` ``, `**bold**`, `*italic*`/`_italic_`, `~~strike~~` and
// `[text](https://…)` links (http, https and mailto only, `rel="nofollow noopener noreferrer"`), plus
// bare `https://` links. Raw HTML is shown as text. Input past `MAX_LEN` characters is ignored.
//
// The tricky part is not the algorithm but the escaping order, and it is v3's: inline code and link
// TARGETS are lifted into `\x01n\x01`/`\x02n\x02` placeholders BEFORE the line is HTML-escaped, then
// bare URLs are linked inside the escaped text (their `&amp;` decoded again for the href), then
// emphasis runs on the escaped text, and the placeholders are put back last. A port that escaped at a
// different point would still pass on plain notes and differ on one link, which is why the fixture's
// dataset carries a note that uses every construct (`itemNotesMd`).
//
// Two runtime limits are named rather than papered over: PHP's `\s` in a `preg_match` without `/u` is
// ASCII (`[ \t\n\r\f\v]`) where JavaScript's is Unicode-aware, and `htmlspecialchars(…, ENT_SUBSTITUTE)`
// replaces a malformed UTF-8 sequence with U+FFFD where a JavaScript string has already failed to
// decode. Neither is reachable through the item form (which stores UTF-8 text) and neither is
// exercised by the capture.

/** `MarkdownRenderer::MAX_LEN` `:26`. */
export const MAX_LEN = 20_000;

/** `htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8')`: `'` is `&#039;`, as PHP prints it. */
const h = (s: string): string =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");

/** `html_entity_decode($s, ENT_QUOTES | ENT_HTML5, 'UTF-8')` for the entities `h()` produces. */
const decode = (s: string): string =>
	s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&amp;/g, "&");

/** `MarkdownRenderer::link()` `:195-200`: the scheme check, then the anchor. */
const link = (url: string, html: string): string =>
	/^(https?:\/\/|mailto:)/i.test(url)
		? `<a href="${h(url)}" rel="nofollow noopener noreferrer" target="_blank">${html}</a>`
		: html;

/** `MarkdownRenderer::emphasis()` `:183-193`, in PHP's order. */
const emphasis = (s: string): string =>
	s
		.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/gu, "<strong>$1</strong>")
		.replace(/__(?=\S)(.+?)(?<=\S)__/gu, "<strong>$1</strong>")
		.replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/gu, "<em>$1</em>")
		.replace(/(?<![\w_])_(?=\S)(.+?)(?<=\S)_(?![\w_])/gu, "<em>$1</em>")
		.replace(/~~(?=\S)(.+?)(?<=\S)~~/gu, "<del>$1</del>");

/**
 * The two placeholders are v3's own control characters (`\x01` for inline code, `\x02` for a link),
 * stripped from the input first. They are written as `RegExp` sources rather than literals so the
 * linter's `noControlCharactersInRegex` rule reads them as escapes and not as stray bytes.
 */
const STRIP = new RegExp("[\\u0001\\u0002]", "g");
const BARE_URL = new RegExp('(?<![\\w"=/])(https?:\\/\\/[^\\s<>"\\u0001\\u0002]{2,1000})', "gi");
const LINK_SLOT = new RegExp("\\u0002(\\d+)\\u0002", "g");
const CODE_SLOT = new RegExp("\\u0001(\\d+)\\u0001", "g");

/** `MarkdownRenderer::inline()` `:151-181`: one line's inline markup. */
const inline = (raw: string): string => {
	let s = raw.replace(STRIP, "");
	const codes: string[] = [];
	s = s.replace(/`([^`]+)`/g, (_all, code: string) => {
		codes.push(`<code>${h(code)}</code>`);
		return `\x01${codes.length - 1}\x01`;
	});
	const links: Array<readonly [string, string]> = [];
	s = s.replace(
		/\[([^\]\n]{1,300})\]\(\s*((?:https?:\/\/|mailto:)[^\s)<>"]{1,1000})\s*\)/gi,
		(_all, text: string, url: string) => {
			links.push([text, url]);
			return `\x02${links.length - 1}\x02`;
		},
	);
	s = h(s).replace(BARE_URL, (_all, found: string) => {
		const url = found.replace(/[.,;:!?)]+$/, "");
		const tail = found.slice(url.length);
		const decoded = decode(url);
		return link(decoded, h(decoded)) + tail;
	});
	s = emphasis(s);
	s = s.replace(LINK_SLOT, (_all, at: string) => {
		const entry = links[Number(at)];
		return entry === undefined ? "" : link(entry[1], emphasis(h(entry[0])));
	});
	return s.replace(CODE_SLOT, (_all, at: string) => codes[Number(at)] ?? "");
};

/** The block parser's working state, one rule per branch of `render()` `:29-85`. */
export const render = (source: string): string => {
	// `mb_substr($src, 0, MAX_LEN)` counts characters, not UTF-16 units.
	const clipped = [...source.replace(/\r\n/g, "\n").replace(/\r/g, "\n")].slice(0, MAX_LEN).join("");
	const lines = clipped.split("\n");
	const out: string[] = [];
	let para: string[] = [];
	let list: { type: "ul" | "ol"; items: string[] } | null = null;
	let quote: string[] = [];

	const flushPara = (): void => {
		if (para.length > 0) {
			out.push(`<p>${para.map(inline).join("<br>")}</p>`);
		}
		para = [];
	};
	const flushList = (): void => {
		if (list !== null) {
			const tag = list.type;
			out.push(`<${tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${tag}>`);
		}
		list = null;
	};
	const flushQuote = (): void => {
		if (quote.length > 0) {
			out.push(`<blockquote>${render(quote.join("\n"))}</blockquote>`);
		}
		quote = [];
	};
	const flushAll = (): void => {
		flushPara();
		flushList();
		flushQuote();
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] as string;
		if (/^\s*```/.test(line)) {
			flushAll();
			const code: string[] = [];
			for (i += 1; i < lines.length && !/^\s*```/.test(lines[i] as string); i += 1) {
				code.push(lines[i] as string);
			}
			out.push(`<pre><code>${h(code.join("\n"))}</code></pre>`);
			continue;
		}
		if (line.trim() === "") {
			flushAll();
			continue;
		}
		const quoted = /^\s{0,3}>\s?(.*)$/.exec(line);
		if (quoted !== null) {
			flushPara();
			flushList();
			quote.push(quoted[1] as string);
			continue;
		}
		flushQuote();
		const heading = /^\s{0,3}(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading !== null) {
			flushAll();
			const level = (heading[1] as string).length + 2;
			out.push(`<h${level}>${inline(heading[2] as string)}</h${level}>`);
			continue;
		}
		if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flushAll();
			out.push("<hr>");
			continue;
		}
		const bullet = /^\s{0,3}([-*+])\s+(.*)$/.exec(line);
		const numbered = bullet === null ? /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/.exec(line) : null;
		const item = bullet ?? numbered;
		if (item !== null) {
			const type = /^\d+$/.test(item[1] as string) ? "ol" : "ul";
			flushPara();
			if (list !== null && list.type !== type) {
				flushList();
			}
			list ??= { type, items: [] };
			list.items.push(item[2] as string);
			continue;
		}
		const continued = list === null ? null : /^\s{2,}(\S.*)$/.exec(line);
		if (list !== null && continued !== null) {
			list.items[list.items.length - 1] += ` ${continued[1] as string}`;
			continue;
		}
		flushList();
		para.push(line);
	}
	flushAll();

	return out.join("\n");
};

/** `MarkdownRenderer::plain()` `:145-148`: the text search and history index. */
export const plain = (source: string): string => source.replace(/[*_`~#>]+/g, "").trim();
