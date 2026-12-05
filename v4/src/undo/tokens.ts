// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Undo tokens, the create half (plan §5 S2.2e-3, D460): `modules/Undo/UndoTokens.php`, 333 lines —
// `enabled()` `:48-51`, `snapshot()` `:59-96`, `files()` `:104-120`, `create()` `:129-139`,
// `newToken()` `:141-144`, `row()` `:154-167` and `prune()` `:232-256` with `pruneBatch()` `:265-287`.
// The consuming half — `get()`, `left()`, `consume()`, `holds()`, `bar()`, `release()` — belongs to
// `e-4`, which is the slice that applies a token; porting a reader with no caller could not be
// tested against anything.
//
// An edit's redirect carries `?undo=<token>` (`ItemController::save()` `:243-250`), and the token only
// exists when the save actually CHANGED something: v3 snapshots the item before the save, snapshots it
// again afterwards, strips `updated_at`, `search` and `image` from both, and compares. A save that
// touched nothing writes no token — which is why an edited-but-identical item's redirect has no query
// string, and the capture holds one of each.
//
// `snapshot()` is one `SELECT *` per table per id. v3 batches the four reads into one round trip on
// D1 (`Writes::rowsMany()`); v4 has no batch read (§10.1), so it is four reads here — the same class
// as the list page's count-and-page pair, and invisible on the wire.
//
// `prune()` runs inside `create()` — every token insert first removes the expired ones and releases
// the files they kept. v4 has no file store to release (nothing is written until the codec, D436), so
// the release half is a no-op with the reason named; the delete half is one batch.
//
// `insertStatement()`/`statementFits()` (`:175-191`) are NOT ported: their only caller is
// `BulkMergeController` (`:144-145`), a later slice, and they measure a statement's bytes with the
// driver's own `escape()` — code with no caller cannot be checked against v3 by anything.

import { type Row, type Sql, statement } from "../db/sql";

/** One snapshotted item: its row exactly as stored, its tags, its photos and its attachments. */
export interface Snapshot {
	readonly row: Row;
	readonly tags: string[];
	readonly photos: Row[];
	readonly attachments: Row[];
}

export class UndoTokens {
	/**
	 * @param seconds the `undo_seconds` setting; 0 turns undo off
	 * @param stamp the clock in the app's stored form, `gmdate('Y-m-d H:i:s')`
	 * @param issueToken a fixed token, for a test that compares the stored row
	 */
	constructor(
		private readonly sql: Sql,
		private readonly seconds: number,
		private readonly stamp: string,
		private readonly issueToken?: () => string,
	) {}

	/** `enabled()` `:48-51`. */
	enabled(): boolean {
		return this.seconds > 0;
	}

	/** `snapshot()` `:59-96`: everything needed to put these items back exactly as they are now. */
	async snapshot(ids: readonly number[]): Promise<Snapshot[]> {
		const out: Snapshot[] = [];
		for (const id of ids) {
			const items = await this.sql.all(statement("SELECT * FROM items WHERE id = ?", [id]));
			const row = items[0];
			if (row === undefined) {
				continue;
			}
			const tags = await this.sql.all(
				statement(
					"SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.name",
					[id],
				),
			);
			const photos = await this.sql.all(
				statement(
					"SELECT file, position, created_at FROM item_photos WHERE item_id = ? ORDER BY position, id",
					[id],
				),
			);
			const attachments = await this.sql.all(
				statement(
					"SELECT file, name, mime, size, created_at FROM item_attachments WHERE item_id = ? ORDER BY id",
					[id],
				),
			);
			out.push({
				row,
				tags: tags.map((tag) => String(tag.name)),
				photos,
				attachments,
			});
		}
		return out;
	}

	/** `files()` `:104-120`: the files a snapshot references, deduplicated in order. */
	static files(snap: readonly Snapshot[]): Array<[string, string]> {
		const out: Array<[string, string]> = [];
		const seen = new Set<string>();
		const add = (kind: string, file: string): void => {
			const key = `${kind}\u0000${file}`;
			if (!seen.has(key)) {
				seen.add(key);
				out.push([kind, file]);
			}
		};
		for (const entry of snap) {
			for (const photo of entry.photos) {
				add("img", String(photo.file));
			}
			const image = entry.row.image;
			if (image !== null && image !== undefined && String(image) !== "") {
				add("img", String(image));
			}
			for (const attachment of entry.attachments) {
				add("att", String(attachment.file));
			}
		}
		return out;
	}

	/** `create()` `:129-139`: store a token; `null` when undo is off or nothing was snapshotted. */
	async create(
		action: string,
		label: string,
		snap: readonly Snapshot[],
		extra: Readonly<Record<string, unknown>> = {},
		files: ReadonlyArray<readonly [string, string]> = [],
	): Promise<string | null> {
		if (!this.enabled() || snap.length === 0) {
			return null;
		}
		await this.prune();
		const token = this.newToken();
		const values = this.row(token, action, label, snap, extra, files);
		await this.sql.batch([
			statement(
				"INSERT INTO undo_tokens (token, action, label, payload, files, created_at, expires_at) VALUES (?,?,?,?,?,?,?)",
				[
					values.token,
					values.action,
					values.label,
					values.payload,
					values.files,
					values.created_at,
					values.expires_at,
				],
			),
		]);
		return token;
	}

	/** `newToken()` `:141-144`: `bin2hex(random_bytes(16))`. */
	newToken(): string {
		if (this.issueToken !== undefined) {
			return this.issueToken();
		}
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	}

	/** `row()` `:154-167`: one `undo_tokens` row, in the table's column order. */
	row(
		token: string,
		action: string,
		label: string,
		snap: readonly Snapshot[],
		extra: Readonly<Record<string, unknown>> = {},
		files: ReadonlyArray<readonly [string, string]> = [],
	): {
		token: string;
		action: string;
		label: string;
		payload: string;
		files: string;
		created_at: string;
		expires_at: string;
	} {
		const now = this.stamp;
		const at = Date.parse(`${now.replace(" ", "T")}Z`);
		const expires = new Date(at + this.seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
		return {
			token,
			action,
			label: [...label].slice(0, 200).join(""),
			payload: JSON.stringify({ items: snap, ...extra }),
			files: JSON.stringify(files),
			created_at: now,
			expires_at: expires,
		};
	}

	/**
	 * `prune()` `:232-256`: drop the expired tokens, in one batch. The files they kept are released
	 * after it commits; v4 writes no files yet (D436), so there is nothing to release.
	 */
	async prune(): Promise<number> {
		const expired = await this.sql.all(
			statement("SELECT token, files FROM undo_tokens WHERE expires_at <= ?", [this.stamp]),
		);
		if (expired.length === 0) {
			return 0;
		}
		await this.sql.batch(
			expired.map((token) => statement("DELETE FROM undo_tokens WHERE token = ?", [String(token.token)])),
		);
		return expired.length;
	}
}
