// D591. The provisioner supplies one JSON binding on each installation's Worker.
// Only a valid policy can express an unlimited resource.
export const resources = ["items", "photos", "users", "import_file_bytes"] as const;
type Resource = (typeof resources)[number];
export type Limits = Partial<Record<Resource, { hard?: number; soft?: number }>>;

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function readLimits(input: unknown): Limits | null {
	if (!record(input) || input.ok !== true || !record(input.limits)) return null;
	const result: Limits = {};
	for (const [name, entry] of Object.entries(input.limits)) {
		const key = resources.find((k) => k === name);
		if (!key || !record(entry)) return null;
		const limit: { hard?: number; soft?: number } = {};
		for (const [field, n] of Object.entries(entry)) {
			if (field !== "hard" && field !== "soft") return null;
			if (n === null) continue;
			if (typeof n !== "number" || n < 0) return null;
			const value = field === "soft" ? Math.ceil(n) : n;
			if (!Number.isSafeInteger(value)) return null;
			limit[field] = value;
		}
		result[key] = limit;
	}
	return result;
}
