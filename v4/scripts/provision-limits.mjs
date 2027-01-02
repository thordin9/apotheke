// Print only the binding for the selected installation. No credentials or network.
import { readFileSync } from "node:fs";
import { readLimits } from "../src/platform/limits.ts";

const file = process.argv[2];
if (!file || process.argv.length !== 3) {
	throw new Error("Provide one installation policy JSON file.");
}
let limits;
try {
	limits = readLimits(JSON.parse(readFileSync(file, "utf8")));
} catch {
	throw new Error("Cannot read installation policy JSON.");
}
if (!limits) throw new Error("Invalid installation limits.");
console.log(JSON.stringify({ APOTHEKE_LIMITS: { ok: true, limits } }, null, 2));
