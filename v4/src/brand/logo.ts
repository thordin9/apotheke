import { env } from "cloudflare:workers";
import { decode, encode } from "fast-png";
import { SaxesParser } from "saxes";
import { redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { settingsFor } from "../control-panel/sections";
import { e } from "../html/escape";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { originalType } from "../media/original";
import { render } from "../media/render";
import { mediaStore } from "../media/serve";
import { BRAND_FILES } from "./store";

const tags = new Set(
	"svg g path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop title desc clipPath mask symbol use text tspan".split(
		" ",
	),
);
const attrs = new Set(
	"id class viewBox width height x y x1 y1 x2 y2 cx cy r rx ry fx fy d points fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity stroke-dasharray stroke-dashoffset stroke-miterlimit opacity transform offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod clip-path clip-rule mask maskUnits clipPathUnits preserveAspectRatio font-family font-size font-weight font-style text-anchor dominant-baseline letter-spacing version href".split(
		" ",
	),
);
const namespace = "http://www.w3.org/2000/svg";
export function cleanSvg(source: string) {
	if (/<!(DOCTYPE|ENTITY)/i.test(source))
		throw new UserError("SVG files with a DOCTYPE or entities are not accepted.", 422);
	const parser = new SaxesParser({ xmlns: true });
	const out: string[] = [];
	let depth = 0,
		skip = 0;
	parser.on("opentag", (tag) => {
		if (++depth > 128) throw new UserError("SVG nesting is too deep.", 422);
		if (skip) {
			skip++;
			return;
		}
		const allowed = tags.has(tag.local) && (!tag.uri || tag.uri === namespace);
		if (depth === 1) {
			if (!allowed || tag.local !== "svg") throw new UserError("That is not a valid SVG image.", 422);
			if (!tag.attributes.viewBox && !(tag.attributes.width && tag.attributes.height))
				throw new UserError("The SVG needs a viewBox (or width and height).", 422);
		}
		if (!allowed) {
			skip = 1;
			return;
		}
		out.push("<" + tag.local);
		if (depth === 1) out.push(` xmlns="${namespace}"`);
		for (const attr of Object.values(tag.attributes)) {
			const key = attr.local,
				v = attr.value;
			if (!attrs.has(key) || (attr.uri && attr.uri !== "http://www.w3.org/1999/xlink")) continue;
			if (key === "href" && !/^#[\w.-]+$/.test(v)) continue;
			if (/\\|\/\*|javascript:|data:|expression\s*\(|url\s*\(/i.test(v) && !/^url\(#[\w.-]+\)$/.test(v))
				continue;
			out.push(` ${key}="${e(v)}"`);
		}
		out.push(">");
	});
	const text = (s: string) => {
		if (depth && !skip) out.push(e(s));
	};
	parser.on("text", text);
	parser.on("cdata", text);
	parser.on("closetag", (tag) => {
		depth--;
		if (skip) skip--;
		else out.push("</" + tag.local + ">");
	});
	try {
		parser.write(source).close();
	} catch (error) {
		if (error instanceof UserError) throw error;
		throw new UserError("That is not a valid SVG image.", 422);
	}
	return out.join("");
}

function ico(images: Uint8Array[]) {
	let offset = 6 + 16 * images.length;
	const data = new Uint8Array(offset + images.reduce((n, img) => n + img.length, 0));
	const view = new DataView(data.buffer);
	view.setUint16(2, 1, true);
	view.setUint16(4, images.length, true);
	for (const [i, img] of images.entries()) {
		const at = 6 + 16 * i;
		data[at] = data[at + 1] = (i + 1) * 16;
		view.setUint16(at + 4, 1, true);
		view.setUint16(at + 6, 32, true);
		view.setUint32(at + 8, img.length, true);
		view.setUint32(at + 12, offset, true);
		data.set(img, offset);
		offset += img.length;
	}
	return data;
}

async function raster(bytes: Uint8Array, bg: string) {
	const info = await env.IMAGES.info(new Response(bytes).body as ReadableStream<Uint8Array>);
	if (!("width" in info) || info.width < 64 || info.height < 64)
		throw new UserError("The logo must be at least 64×64 pixels.", 422);
	if (info.width > 4096 || info.height > 4096)
		throw new UserError("The logo can be at most 4096×4096 pixels.", 422);
	const colour = [0, 2, 4].map((i) => Number.parseInt(bg.slice(i + 1, i + 3), 16));
	async function square(size: number, inset = 0) {
		const side = Math.round(size * (1 - 2 * inset));
		const scaled = decode(
			await render(bytes, { width: side, height: side, fit: "contain" }, { format: "image/png" }),
		);
		const pixels = new Uint8Array(size * size * 4);
		const left = Math.floor((size - scaled.width) / 2),
			top = Math.floor((size - scaled.height) / 2);
		if (scaled.depth !== 8 || left < 0 || top < 0) throw new UserError("Could not read that image.", 422);
		for (let y = 0; y < size; y++)
			for (let x = 0; x < size; x++) {
				const target = (y * size + x) * 4;
				const pos = ((y - top) * scaled.width + x - left) * scaled.channels;
				const inside = x >= left && x < left + scaled.width && y >= top && y < top + scaled.height;
				const alpha = inside
					? scaled.channels % 2 === 0
						? Number(scaled.data[pos + scaled.channels - 1])
						: 255
					: 0;
				for (let c = 0; c < 3; c++) {
					const value = inside ? Number(scaled.data[pos + (scaled.channels < 3 ? 0 : c)]) : 0;
					pixels[target + c] = inset
						? Math.round((value * alpha + Number(colour[c]) * (255 - alpha)) / 255)
						: value;
				}
				pixels[target + 3] = inset ? 255 : alpha;
			}
		return encode({ width: size, height: size, channels: 4, data: pixels });
	}
	const big = await square(512),
		small = await square(32);
	return {
		"logo.png": big,
		"icon-32.png": small,
		"icon-180.png": await square(180, 0.08),
		"icon-192.png": await square(192),
		"icon-512.png": big,
		"icon-maskable-512.png": await square(512, 0.2),
		"favicon.ico": ico([await square(16), small, await square(48)]),
	};
}

export async function logo(ctx: Ctx) {
	const settings = await settingsFor(ctx);
	const store = mediaStore(ctx);
	const files: Record<string, string | Uint8Array> = {};
	let type = "";
	try {
		if (!ctx.path.endsWith("/reset")) {
			const file = ctx.files.get("logo");
			if (!file?.size) throw new UserError("Choose a logo to upload.", 422);
			if (file.size > 2097152) throw new UserError("That logo is too large (max 2 MB).", 422);
			const bytes = new Uint8Array(await file.arrayBuffer());
			if (originalType(bytes)) {
				type = "png";
				Object.assign(files, await raster(bytes, String((await settings.values()).icon_background)));
			} else {
				if (!/^\s*<(?:svg\b|\?xml|!--)/.test(new TextDecoder().decode(bytes.subarray(0, 512))))
					throw new UserError("Unsupported logo. Use SVG, PNG, JPEG or WebP.", 422);
				if (file.size > 524288) throw new UserError("That SVG is too large (max 512 KB).", 422);
				files["logo.svg"] = cleanSvg(new TextDecoder().decode(bytes));
				type = "svg";
			}
		}
	} catch (error) {
		if (!(error instanceof UserError)) throw error;
		return html(
			`<main><p class="err" role="alert">${e(error.message)}</p><a href="/settings/appearance">Back to appearance</a></main>`,
			422,
		);
	}
	const prior = new Map<string, ArrayBuffer | null>();
	for (const name of Object.keys(BRAND_FILES)) prior.set("brand/" + name, await store.get("brand/" + name));
	try {
		for (const name of Object.keys(BRAND_FILES)) {
			const key = "brand/" + name;
			const content = files[name];
			if (content !== undefined) await store.put(key, content);
			else if (prior.get(key)) await store.delete(key);
		}
		await settings.store({ logo: type });
	} catch (error) {
		for (const [key, old] of prior)
			if (old) await store.put(key, old);
			else await store.delete(key);
		throw error;
	}
	return redirectTo(ctx, "/settings/appearance?done=" + (type ? "logo" : "logo-reset"));
}
