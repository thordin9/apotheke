import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// The historical parity suite pins its SQLite fixture; application boots default to D1.
const fromEnvironment = (name: string): string => {
	const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
	return proc?.env?.[name] ?? "";
};

const bindings = (): Record<string, string> => {
	const driver = fromEnvironment("DB_DRIVER");

	return {
		RQLITE_URL: fromEnvironment("RQLITE_URL"),
		RQLITE_AUTH: fromEnvironment("RQLITE_AUTH"),
		DB_DRIVER: driver || "sqlite",
	};
};

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: bindings() },
		}),
	],
	test: {
		include: ["test/**/*.spec.ts"],
	},
});
