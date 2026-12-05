// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Putting items back (plan §5 S2.2e-4, D473): `modules/Catalog/Items/UndoApply.php`, 116 lines —
// `apply()` `:36-44` and `put()` `:52-115` — over `UndoTokens::get()/consume()` and
// `ItemRepository::save()`/`get()`/`input()`, `TagRepository::set()` and `ItemHistory`.
//
// ONE BATCH is the whole point of this file, and it is where v4 differs from v3 in expression only:
//
//   * v3 wraps `put()` in `Writes::transaction()` on SQLite and in the caller's unit of work on D1;
//     v4's `Sql.batch()` is already the whole transaction, so the token's delete, the restored rows
//     and the unused-tags sweep are one `runUnit()`.
//   * the token is used ONCE. v3 gets that from the unit's own step count (`$uow->write(…, 1, $gone)`);
//     here the same decision is a `guard()` on the token's existence as the batch's first statement,
//     immediately followed by the delete — a second apply finds no row and answers 410 with nothing
//     written.
//   * the ITEM's guard is v3's `save()`, which the update branch joins through `saveItem({compose})`;
//     a restored delete re-inserts the snapshotted row AS STORED (its id, `search`, `sort_key`, all of
//     it), which is why that branch does not go through `save()` in v3 either.
//   * `$ok()` `:68`: a location or category that has since vanished restores the item WITHOUT it —
//     `null`, not the stale id, and not an error.
//
// Reads happen before the batch (D430): the token, each item's presence, the taxonomy check. What is
// left inside the batch is every write, so a rolled-back restore takes all of it with it.

import type { ActivityLogger } from "../activity/logger";
import { UserError } from "../auth/users";
import { getItem } from "../catalog/item-repo";
import { type SaveInput, saveInputOf, saveItem } from "../catalog/item-save";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Sql, type Statement, statement } from "../db/sql";
import { type Kind, get as taxonomyGet } from "../taxonomy/repo";
import { set as setTags } from "../taxonomy/tags";
import type { Snapshot, UndoTokens } from "./tokens";

/** `This can no longer be undone.` `:54` — the one refusal this module answers. */
export const GONE = "This can no longer be undone.";

/** What `apply()` answers: `{action, label, ids, back}` `:113`. */
export interface Applied {
	readonly action: string;
	readonly label: string;
	readonly ids: number[];
	readonly back: string;
}

export interface ApplyOptions {
	readonly sql: Sql;
	readonly tokens: UndoTokens;
	/** The request's clock in the app's stored form. */
	readonly now: string;
	readonly history: ActivityLogger;
}

/** `apply()` `:36-44` over `put()` `:52-115`. Throws the 410 `UserError` when the token is gone. */
export const applyUndo = async (token: string, options: ApplyOptions): Promise<Applied> => {
	const { sql, tokens, now, history } = options;
	const row = await tokens.get(token);
	if (row === null) {
		throw new UserError(GONE, 410);
	}
	const action = String(row.action);
	const payload = JSON.parse(String(row.payload)) as {
		readonly items?: readonly Snapshot[];
		readonly back?: unknown;
	};
	const steps: Statement[] = [
		// The batch's first step: a second apply finds nothing to delete and writes nothing.
		guard("NOT EXISTS (SELECT 1 FROM undo_tokens WHERE token = ?)", [token]),
		statement("DELETE FROM undo_tokens WHERE token = ?", [token]),
	];
	const ids: number[] = [];
	const kept = async (kind: Kind, value: unknown): Promise<number | null> => {
		if (value === null || value === undefined) {
			return null;
		}
		return (await taxonomyGet(sql, kind, Number(value))) === null ? null : Number(value);
	};
	for (const snapshot of payload.items ?? []) {
		const stored: Record<string, unknown> = { ...snapshot.row };
		const id = Number(stored.id);
		stored.location_id = await kept("location", stored.location_id);
		stored.category_id = await kept("category", stored.category_id);
		if (action === "delete") {
			if ((await getItem(sql, id)) !== null) {
				continue;
			}
			steps.push(insertRow("items", stored));
			for (const photo of snapshot.photos) {
				steps.push(
					statement("INSERT INTO item_photos (item_id, file, position, created_at) VALUES (?,?,?,?)", [
						id,
						photo.file,
						Number(photo.position),
						photo.created_at,
					]),
				);
			}
			for (const attachment of snapshot.attachments) {
				steps.push(
					statement(
						"INSERT INTO item_attachments (item_id, file, name, mime, size, created_at) VALUES (?,?,?,?,?,?)",
						[
							id,
							attachment.file,
							attachment.name,
							attachment.mime,
							Number(attachment.size),
							attachment.created_at,
						],
					),
				);
			}
			await setTags(sql, id, snapshot.tags, now, steps);
			history.queue(steps, {
				itemId: id,
				itemName: String(stored.name),
				action: "restored",
				details: { undo: "delete" },
			});
		} else {
			const item = await getItem(sql, id);
			if (item === null) {
				continue; // deleted since; nothing to put back
			}
			const whole: SaveInput = {
				name: String(stored.name),
				location_id: stored.location_id as number | null,
				category_id: stored.category_id as number | null,
				quantity: Number(stored.quantity),
				min_qty: stored.min_qty === null || stored.min_qty === undefined ? null : Number(stored.min_qty),
				notes: String(stored.notes),
				tags: snapshot.tags,
				value_cents:
					stored.value_cents === null || stored.value_cents === undefined ? null : Number(stored.value_cents),
				purchase_date: (stored.purchase_date ?? null) as string | null,
				expires_on: (stored.expires_on ?? null) as string | null,
				serial: String(stored.serial),
				barcode: String(stored.barcode ?? ""),
			};
			// A bulk action puts back only the fields it changed; an edit puts the whole row back.
			const input: SaveInput =
				action === "edit"
					? { ...whole, reason: "undo" }
					: {
							...saveInputOf(item),
							location_id: whole.location_id,
							category_id: whole.category_id,
							tags: snapshot.tags,
							reason: "undo",
						};
			await saveItem({
				sql,
				existing: item,
				input,
				removeImage: false,
				now,
				history,
				compose: steps,
			});
		}
		ids.push(id);
	}
	steps.push(statement("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM item_tags)"));
	try {
		await runUnit(sql, steps);
	} catch (error) {
		if (error instanceof GuardFailed) {
			// The token went between the read and the batch: the same answer as a token already used.
			throw new UserError(GONE, 410);
		}
		throw error;
	}
	return {
		action,
		label: String(row.label),
		ids,
		back: payload.back === undefined || payload.back === null ? "" : String(payload.back),
	};
};

/** `INSERT INTO <table> (…) VALUES (…)` from the row as stored — v3 inserts the snapshot's own keys. */
const insertRow = (table: string, row: Readonly<Record<string, unknown>>): Statement => {
	const columns = Object.keys(row);
	return statement(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		columns.map((column) => row[column]),
	);
};
