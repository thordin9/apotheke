import { redirectTo } from "../auth/session-routes";
import { viewerOf } from "../control-panel/sections";
import { type Sql, statement } from "../db/sql";
import { icon } from "../html/icons";
import { menu } from "../html/menu";
import { pageEnd, pageStart } from "../html/page";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { BARCODE_MAX, barcode } from "./item-input";
import { shellFor } from "./item-page";
import { ItemView } from "./item-view";

const encode = (code: string) =>
	encodeURIComponent(code).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// Two matches are enough to distinguish a unique item from a shared product code.
export async function barcodeTarget(sql: Sql, raw: string): Promise<string> {
	const code = barcode(raw);
	if (!code) return "/barcode";
	const matches = await sql.all(
		statement("SELECT id FROM items WHERE barcode = ? ORDER BY id LIMIT 2", [code]),
	);
	if (matches.length === 1) return `/item/${matches[0]?.id}`;
	return (matches.length ? "/?q=" : "/new?barcode=") + encode(code);
}

export async function lookupBarcode(ctx: Ctx): Promise<Response> {
	let raw: string;
	try {
		raw = decodeURIComponent(ctx.path.slice("/barcode/".length));
	} catch {
		return new Response(null, { status: 400 });
	}
	const result = redirectTo(ctx, await barcodeTarget(ctx.session.sql, raw));
	result.headers.set("Cache-Control", "no-store");
	return result;
}

export async function barcodePage(ctx: Ctx): Promise<Response> {
	const code = barcode(ctx.url.searchParams.get("code") ?? "");
	if (code) {
		// URL parsers normalize dot segments even when percent-encoded.
		if (code === "." || code === "..") return redirectTo(ctx, await barcodeTarget(ctx.session.sql, code));
		return redirectTo(ctx, `/barcode/${encode(code)}`);
	}
	await ctx.session.ensureToken();
	const shell = shellFor(ctx);
	return html(
		pageStart(shell, "Barcode", "page-barcode") +
			`<header class="top top-simple">
  <div class="bar">
    <a class="btn btn-ghost btn-round" href="/" aria-label="Back">${icon("back")}</a>
    <h1 class="title-sm">Find by barcode</h1>
    ${menu(shell, viewerOf(ctx))}  </div>
</header>
<main class="wrap narrow">
  <form method="get" action="/barcode" class="barcode-form" id="barcode-form">
    <div class="field">
      <label class="field-l" for="code">Barcode</label>
      <div class="scanrow">
        <input type="text" name="code" id="code" required maxlength="${BARCODE_MAX}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" placeholder="e.g. 4006381333931">
        <button type="button" class="btn" data-scan="#code" data-scan-submit hidden>${icon("qr")} Scan</button>
      </div>
    </div>
    <button class="btn btn-primary btn-wide" id="code-go">${icon("search")} Look up</button>
  </form>
  <p class="hint" id="scan-hint">Type the digits under the barcode. If one item has this barcode it opens. If none does, a new item is started with the code filled in.</p>
</main>
` +
			ItemView.scanDialog() +
			pageEnd(shell),
	);
}
