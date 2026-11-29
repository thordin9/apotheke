// biome-ignore-all lint/suspicious/noFocusedTests: `fit()` is `Accent::fit()`, a colour mixer. The
// rule matches the name; there is no test and no `it.only`/`fit()` in this file.
// Citations (D168/D172): the `modules/` paths below are read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// `Accent` (`modules/Settings/Branding/Accent.php`), ported: the arithmetic behind `/theme.css` and
// behind the manifest's `theme_color`. It is not a colour table — v3 derives a light and a dark
// variant that both pass WCAG AA (4.5:1) against the page's own backgrounds, and moves the colour the
// smallest distance towards black or white that reaches that ratio (`fit()`), so a low-contrast accent
// still paints readable text.
//
// Two shades are hand-picked rather than fitted, and both are v3's: the default accent's dark variant
// (`DEFAULT_DARK`) and the retired indigo's (`INDIGO_DARK`), because a stored copy of the old default
// keeps the shade it shipped with. `INDIGO` + `INDIGO_DARK` are why this file names a colour it no
// longer offers.
//
// Not ported, because nothing in v4 reads them yet: `warnings()` (the Control Panel's "this colour is
// 3.21:1, so light mode uses #…" notices — P1's appearance form) and `PRESETS` (the picker's ten
// swatches). Both live in the same PHP class; a reader looking for them should find this paragraph
// rather than conclude they were dropped.

/** `SettingsSchema::ACCENT_DEFAULT`: the accent that needs no generated stylesheet. */
export const ACCENT_DEFAULT = "#5b3b8e";

/** `Accent::DEFAULT_DARK`: the default accent's hand-picked dark variant. */
export const DEFAULT_DARK = "#b7a0e6";

/** `Accent::INDIGO`: the previous default, kept so a stored copy still recognises itself. */
export const INDIGO = "#4f46e5";

/** `Accent::INDIGO_DARK`: that default's hand-picked dark variant. */
export const INDIGO_DARK = "#8b93ff";

/** The backgrounds the accent is checked against: page and card, in each mode. */
export const BG_LIGHT: readonly string[] = ["#fdfcfa", "#f6f4f0"];
export const BG_DARK: readonly string[] = ["#0f252c", "#152e36"];

/** `Accent::rgb()`: a `#rrggbb` string as three 0–255 numbers. */
export const rgb = (hex: string): [number, number, number] => {
	const h = hex.replace(/^#/, "");
	return [
		Number.parseInt(h.slice(0, 2), 16),
		Number.parseInt(h.slice(2, 4), 16),
		Number.parseInt(h.slice(4, 6), 16),
	];
};

/** `Accent::hex()`: three numbers back to `#rrggbb`, each clamped then rounded. */
export const hex = (channels: readonly number[]): string =>
	`#${channels
		.map((v) =>
			Math.round(Math.max(0, Math.min(255, v)))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;

/** `Accent::luminance()`: WCAG relative luminance. */
export const luminance = (hexColor: string): number => {
	const [r, g, b] = rgb(hexColor).map((v) => {
		const c = v / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** `Accent::contrast()`: WCAG contrast ratio, 1–21. */
export const contrast = (a: string, b: string): number => {
	const [x, y] = [luminance(a), luminance(b)];
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

/** `Accent::mix()`: `hexColor` moved towards `to` by `t` (0–1). */
export const mix = (hexColor: string, to: string, t: number): string => {
	const a = rgb(hexColor);
	const b = rgb(to);
	return hex([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
};

/**
 * `Accent::fit()`: the smallest step towards `to` (of fifty) whose contrast against **every** one of
 * `backgrounds` reaches `ratio`. Fifty-one samples, as v3 takes them; if none reaches it, `to` itself.
 */
export const fit = (hexColor: string, backgrounds: readonly string[], to: string, ratio = 4.5): string => {
	for (let i = 0; i <= 50; i += 1) {
		const candidate = mix(hexColor, to, i / 50);
		if (Math.min(...backgrounds.map((bg) => contrast(candidate, bg))) >= ratio) {
			return candidate;
		}
	}
	return to;
};

export interface Variant {
	readonly accent: string;
	readonly hover: string;
	readonly ink: string;
	readonly soft: string;
	readonly shadow: string;
	readonly contrast: number;
	readonly ink_contrast: number;
}

export interface Variants {
	readonly light: Variant;
	readonly dark: Variant;
	readonly raw: { readonly light: number; readonly dark: number };
	readonly adjusted: { readonly light: boolean; readonly dark: boolean };
}

/** `Accent::variants()`: the light and dark variants, with ink, hover, tint and shadow. */
export const variants = (input: string): Variants => {
	const hexColor = input.toLowerCase();
	const light = fit(hexColor, BG_LIGHT, "#000000");
	// Plum and the previous indigo default keep their hand-picked dark shades.
	const picked =
		hexColor === ACCENT_DEFAULT.toLowerCase() ? DEFAULT_DARK : hexColor === INDIGO ? INDIGO_DARK : null;
	const dark = picked ?? fit(hexColor, BG_DARK, "#ffffff");
	const ink = (c: string): string =>
		contrast(c, "#ffffff") >= contrast(c, "#0b0b10") ? "#ffffff" : "#0b0b10";
	const rgba = (c: string, a: number): string =>
		`rgba(${rgb(c)
			.map((v) => Math.trunc(v))
			.join(",")},${a})`;
	const one = (c: string, backgrounds: readonly string[], to: string, soft: number): Variant => ({
		accent: c,
		hover: mix(c, to, 0.15),
		ink: ink(c),
		soft: rgba(c, soft),
		shadow: rgba(c, 0.4),
		contrast: Math.round(Math.min(...backgrounds.map((bg) => contrast(c, bg))) * 100) / 100,
		ink_contrast: Math.round(contrast(c, ink(c)) * 100) / 100,
	});
	return {
		light: one(light, BG_LIGHT, "#000000", 0.1),
		dark: one(dark, BG_DARK, "#ffffff", 0.16),
		raw: {
			light: Math.round(Math.min(...BG_LIGHT.map((bg) => contrast(hexColor, bg))) * 100) / 100,
			dark: Math.round(Math.min(...BG_DARK.map((bg) => contrast(hexColor, bg))) * 100) / 100,
		},
		adjusted: { light: light !== hexColor, dark: picked === null && dark !== hexColor },
	};
};

/**
 * `Accent::css()`: `/theme.css`'s text for a custom accent, and `''` for the default — the default
 * needs no stylesheet, which is why `page.ts` prints no `<link>` for it either.
 */
export const accentCss = (input: string): string => {
	if (input.toLowerCase() === ACCENT_DEFAULT.toLowerCase()) {
		return "";
	}
	const v = variants(input);
	const vars = (x: Variant): string =>
		`--accent:${x.accent};--accent-2:${x.hover};--accent-ink:${x.ink};--accent-soft:${x.soft};--accent-shadow:${x.shadow}`;
	return (
		`/* Apotheke accent ${input} (generated) */\n` +
		`:root{${vars(v.light)}}\n` +
		`:root[data-theme=dark]{${vars(v.dark)}}\n` +
		`@media (prefers-color-scheme:dark){:root:not([data-theme=light]):not([data-theme=dark]){${vars(v.dark)}}}\n`
	);
};
