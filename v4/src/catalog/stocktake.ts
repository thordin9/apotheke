import { UserError } from "../auth/users";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Row, type Sql, type Statement, statement } from "../db/sql";
import { locationsById } from "../taxonomy/repo";
import { barcode } from "./item-input";

async function commit(sql: Sql, steps: Statement[]) {
	try {
		await runUnit(sql, steps);
	} catch (error) {
		if (error instanceof GuardFailed)
			throw new UserError("This stocktake is already finished or the location changed.", 409);
		throw error;
	}
}
// Read paths in the same snapshot as the items. Keep the query independent
// of the number of locations and D1's bound parameter limit.
const paths = `WITH RECURSIVE paths(id,path) AS (
 SELECT id,name FROM locations WHERE parent_id IS NULL
 UNION ALL SELECT l.id,p.path || ' › ' || l.name FROM locations l JOIN paths p ON p.id=l.parent_id
)`;
export async function start(sql: Sql, loc: number, now: string) {
	const [root] = await sql.all(statement("SELECT id FROM locations WHERE id=?", [loc]));
	if (!root) throw new UserError("That location no longer exists.", 404);
	const open = "SELECT id FROM stocktakes WHERE location_id=? AND status='open' ORDER BY id DESC LIMIT 1";
	// Freeze the subtree and its inventory in the same transaction. A second start resumes
	// the original snapshot, even if items have since been added to the location.
	await commit(sql, [
		guard("NOT EXISTS(SELECT 1 FROM locations WHERE id=?)", [loc]),
		statement(
			`${paths} INSERT INTO stocktakes(location_id,location_name,status,started_at) SELECT id,path,'open',? FROM paths WHERE id=? AND NOT EXISTS(${open})`,
			[now, loc, loc],
		),
		statement(
			`${paths}, tree(id) AS (SELECT ? UNION SELECT l.id FROM locations l JOIN tree t ON t.id=l.parent_id)
 INSERT INTO stocktake_lines(stocktake_id,item_id,item_name,expected,home_location_id,home_location)
 SELECT (${open}),i.id,i.name,1,i.location_id,p.path FROM items i JOIN tree t ON i.location_id=t.id
 JOIN paths p ON p.id=i.location_id WHERE changes()=1 ORDER BY i.sort_key,i.id`,
			[loc, loc],
		),
	]);
	const [s] = await sql.all(statement(open, [loc]));
	if (!s) throw new UserError("This stocktake is finished.", 409);
	return Number(s.id);
}
export async function resolve(sql: Sql, raw: string) {
	const code = raw.trim();
	if (!code) throw new UserError("Scan or type a code.", 422);
	const qr = /\/item\/(\d{1,12})(?:[/?#]|$)/.exec(code) ?? /^#(\d{1,12})$/.exec(code);
	const cleaned = barcode(code);
	const rows = await sql.all(
		qr
			? statement("SELECT id FROM items WHERE id=?", [Number(qr[1])])
			: statement("SELECT id FROM items WHERE barcode=? AND barcode<>''", [cleaned]),
	);
	if (!rows[0])
		throw new UserError(qr ? "No item has that QR code." : `No item has the barcode “${cleaned}”.`, 404);
	if (rows.length > 1)
		throw new UserError(`${rows.length} items have this barcode – tick the right one in the list.`, 409);
	return Number(rows[0].id);
}
const closed = (id: number) =>
	guard("NOT EXISTS(SELECT 1 FROM stocktakes WHERE id=? AND status='open')", [id]);
export async function check(sql: Sql, id: number, item: number, found: boolean, now: string) {
	const [it] = await sql.all(
		statement(
			"SELECT i.name,i.location_id,l.expected FROM items i LEFT JOIN stocktake_lines l ON l.item_id=i.id AND l.stocktake_id=? WHERE i.id=?",
			[id, item],
		),
	);
	if (!it) throw new UserError("Item not found.", 404);
	const home = (await locationsById(sql)).get(Number(it.location_id))?.path ?? "";
	const steps = [
		closed(id),
		guard("NOT EXISTS(SELECT 1 FROM items WHERE id=? AND location_id IS ?)", [item, it.location_id]),
	];
	if (found)
		steps.push(
			statement(
				`INSERT INTO stocktake_lines(stocktake_id,item_id,item_name,expected,home_location_id,home_location,found,found_at) VALUES(?,?,?,0,?,?,1,?)
 ON CONFLICT(stocktake_id,item_id) DO UPDATE SET found=1,found_at=excluded.found_at`,
				[id, item, it.name, it.location_id, home, now],
			),
		);
	else
		steps.push(
			statement("DELETE FROM stocktake_lines WHERE stocktake_id=? AND item_id=? AND expected=0", [id, item]),
			statement("UPDATE stocktake_lines SET found=0,found_at=NULL WHERE stocktake_id=? AND item_id=?", [
				id,
				item,
			]),
		);
	await commit(sql, steps);
	const state = it.expected ? (found ? "found" : "missing") : found ? "misplaced" : "none";
	const name = `“${it.name}”`;
	return {
		state,
		message: {
			found: `Found ${name}`,
			missing: `Unticked ${name}`,
			none: `Removed ${name}`,
			misplaced: `${name} belongs in ${home || "no location"} – marked as misplaced`,
		}[state],
	};
}
export async function finish(
	sql: Sql,
	s: Row,
	action: "cancel" | "finish",
	move: boolean,
	now: string,
	actor: string | null,
) {
	const id = Number(s.id);
	const steps = [
		closed(id),
		statement("UPDATE stocktakes SET status=?,finished_at=? WHERE id=?", [
			action === "cancel" ? "cancelled" : "done",
			now,
			id,
		]),
	];
	if (action === "cancel") {
		await commit(sql, steps);
		return 0;
	}
	if (move) {
		const to = s.location_id;
		if (to == null)
			throw new UserError("The location was deleted – misplaced items cannot be moved there.", 409);

		steps.push(
			guard("NOT EXISTS(SELECT 1 FROM stocktakes WHERE id=? AND location_id=?)", [id, to]),
			statement(
				"UPDATE stocktake_lines SET moved=1 WHERE stocktake_id=? AND expected=0 AND item_id IN (SELECT id FROM items WHERE location_id IS NOT ?)",
				[id, to],
			),
			statement(
				`${paths}
 INSERT INTO activity(item_id,item_name,action,details,created_at,actor)
 SELECT i.id,i.name,'moved',json_object('from',coalesce(p.path,''),'to',(SELECT path FROM paths WHERE id=?),'reason','stocktake'),?,?
 FROM items i JOIN stocktake_lines l ON l.item_id=i.id LEFT JOIN paths p ON p.id=i.location_id WHERE l.stocktake_id=? AND l.moved=1`,
				[to, now, actor, id],
			),
			statement(
				"UPDATE items SET location_id=?,updated_at=? WHERE id IN (SELECT item_id FROM stocktake_lines WHERE stocktake_id=? AND moved=1)",
				[to, now, id],
			),
		);
	}
	steps.push(
		statement(
			`UPDATE stocktakes SET summary=(SELECT json_object('expected',total(expected),'found',total(found*expected),'missing',total((1-found)*expected),'misplaced',total(1-expected),'moved',total(moved)) FROM stocktake_lines WHERE stocktake_id=?), moves_applied=(SELECT count(*) FROM stocktake_lines WHERE stocktake_id=? AND moved=1) WHERE id=?`,
			[id, id, id],
		),
	);
	await commit(sql, steps);
	return Number(
		(await sql.all(statement("SELECT moves_applied FROM stocktakes WHERE id=?", [id])))[0]?.moves_applied,
	);
}
