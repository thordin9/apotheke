import type { Env } from "../env";
import { readLimits } from "./limits";
import { decodeKey } from "./secrets";

// Compare decoded bytes so optional prefixes and padding cannot disguise the public fixture.
const DEV_DIGEST = "66bba43db6a2ba73b33b1937adba689d3d2ea7a910a101c6b720f1a2cef5bb8c";

export const configured = async (env: Env): Promise<boolean> => {
	if (env.LOCAL_EMULATION === "1" && !env.APOTHEKE_HOSTED) {
		return true;
	}
	if (!readLimits(env.APOTHEKE_LIMITS)) return false;
	const key = decodeKey(env.APP_KEY);
	if (!key || !env.APP_PASSWORD?.trim() || env.DB_DRIVER !== "d1" || env.APOTHEKE_HOSTED !== "1") {
		return false;
	}
	const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(key));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") !== DEV_DIGEST;
};
