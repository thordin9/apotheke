import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { configured } from "../../src/platform/production";

it("requires private production bindings before boot", async () => {
	const { APP_KEY, ...bindings } = env;
	const production = {
		...bindings,
		LOCAL_EMULATION: "",
		APOTHEKE_HOSTED: "1",
		APOTHEKE_LIMITS: { ok: true, limits: {} },
		DB_DRIVER: "d1",
		APP_PASSWORD: crypto.randomUUID(),
	};
	expect(Boolean(APP_KEY)).toBe(true);
	expect(await configured(production)).toBe(false);
	expect(await configured({ ...production, APP_KEY: "malformed" })).toBe(false);
	expect(await configured({ ...production, APP_KEY: APP_KEY ?? "" })).toBe(false);
	expect(await configured({ ...production, APP_KEY: `base64:${APP_KEY?.replace(/^base64:/, "")}` })).toBe(
		false,
	);
	const valid = { ...production, APP_KEY: btoa(crypto.randomUUID().slice(0, 32)) };
	expect(await configured(valid)).toBe(true);
	expect(await configured({ ...valid, APOTHEKE_LIMITS: undefined })).toBe(false);
	expect(await configured({ ...valid, APP_PASSWORD: "" })).toBe(false);
	expect(await configured({ ...valid, DB_DRIVER: "sqlite" })).toBe(false);
});
