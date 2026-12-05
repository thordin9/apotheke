// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// v3's `Ref` (`modules/Core/Database/Ref.php`) and `UnitOfWork::insert()`, which a v4 batch needs for the
// same reason v3's D1 path needs it: a created row's id is known only when the batch runs, and the
// statements after the insert want to point at it (`item_tags`, `activity`, a new location on an item).
//
// v3 keeps the id in a `uow_refs` row — the table v4's schema already has (`0031 unit_of_work`,
// `migrations.ts:597`) — and rewrites each later statement that binds the ref. v4 has no statement
// rewriting, so the carrier is claimed by ONE extra statement in the same batch and the later
// statements select it back:
//
//   INSERT INTO items (…) VALUES (…)                       -- the row itself
//   INSERT INTO uow_refs (ulid, id) VALUES (?, last_insert_rowid())
//   guard: the carrier row must exist
//   INSERT INTO item_tags (item_id, tag_id) SELECT (SELECT id FROM uow_refs WHERE ulid = ?), id …
//   …
//   DELETE FROM uow_refs WHERE ulid IN (…)
//
// `last_insert_rowid()` is SQLite's, and it is the right reading on all three backends for the same
// reason: a batch is one transaction on one connection (D1's `batch`, the Installation object's
// `transactionSync`, rqlite's `?transaction`), so "the last row this connection inserted" is the row
// the statement before it inserted. Nothing else runs between the two statements.
//
// A second claim form exists for a row that may already be there: an entry created with
// `ON CONFLICT (name_key) DO NOTHING` is claimed BY ITS KEY
// (`claimByKey()`), which answers the existing row's id as well as the new one's — which is exactly
// what v3's `TaxonomyRepository::create()` decides after its insert.
//
// The carrier rows never outlive their batch: `dropRefs()` is the last statement of every one, and a
// batch that rolls back takes them with it. `requireRef()` is in between, so a batch whose claim
// silently matched nothing aborts instead of writing a NULL id.

import { guard } from "./guard";
import { type Statement, statement } from "./sql";

/** A created row's id, not known until the batch runs. */
export interface Ref {
	readonly ulid: string;
}

/** A fresh carrier id. v3 used a ULID; only uniqueness is load-bearing here, and `uow_refs` is empty. */
export const newRef = (): Ref => ({ ulid: crypto.randomUUID() });

/** The SQL expression that reads a ref back. It binds one parameter: the ref's `ulid`. */
export const REF_ID = "(SELECT id FROM uow_refs WHERE ulid = ?)";

/** Claim the row the previous statement inserted. */
export const claimInsert = (ref: Ref): Statement =>
	statement("INSERT INTO uow_refs (ulid, id) VALUES (?, last_insert_rowid())", [ref.ulid]);

/**
 * Claim the row the previous INSERT … ON CONFLICT DO NOTHING left in `table` under `name_key`: the new
 * row or the one that was already there, whichever the key answers.
 */
export const claimByKey = (ref: Ref, table: string, nameKey: string): Statement =>
	statement(`INSERT INTO uow_refs (ulid, id) SELECT ?, id FROM ${table} WHERE name_key = ?`, [
		ref.ulid,
		nameKey,
	]);

/** Abort the batch when the claim matched nothing: the next statements would write a NULL id. */
export const requireRef = (ref: Ref): Statement =>
	guard("NOT EXISTS (SELECT 1 FROM uow_refs WHERE ulid = ?)", [ref.ulid]);

/** The last statement of a batch that claimed refs. */
export const dropRefs = (refs: readonly Ref[]): Statement =>
	statement(`DELETE FROM uow_refs WHERE ulid IN (${refs.map(() => "?").join(", ")})`, [
		...refs.map((ref) => ref.ulid),
	]);
