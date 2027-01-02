import { UserError } from "../auth/users";
import type { Limits } from "../platform/limits";
import type { Sql, Statement } from "./sql";

const counters = [
	["items", "items", "items"],
	["photos", "item_photos", "photos"],
	["users", "users", "user accounts"],
] as const;

// Reconcile the dedicated installation's triggers in one D1 transaction before seed.
// AFTER sees actual inserts, including every row of INSERT SELECT and all earlier
// statements in the unit. RAISE aborts the statement and D1 rolls back the batch.
export async function installQuotas(sql: Sql, limits: Limits): Promise<void> {
	const steps: Statement[] = [];
	for (const [key, table] of counters) {
		const name = `apotheke_quota_${key}`;
		steps.push({ sql: `DROP TRIGGER IF EXISTS ${name}` });
		const hard = limits[key]?.hard;
		if (hard === undefined) continue;
		if (!Number.isSafeInteger(hard) || hard < 0) throw new Error("Invalid quota");
		steps.push({
			sql: `CREATE TRIGGER ${name} AFTER INSERT ON ${table}
				WHEN (SELECT count(*) FROM ${table}) > ${hard}
				BEGIN SELECT RAISE(ABORT, 'apotheke_quota_${key}:${hard}'); END`,
		});
	}
	await sql.batch(steps);
}

export class QuotaExceeded extends UserError {}
export function quotaError(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const match = /apotheke_quota_(items|photos|users):(\d+)/.exec(error.message);
	const resource = counters.find(([key]) => key === match?.[1]);
	return match && resource ? new QuotaExceeded(`Your plan allows ${match[2]} ${resource[2]}.`, 422) : error;
}
