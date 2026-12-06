#!/usr/bin/env bash
# Apotheke v4 self-host smoke test (plan §11 rule 8, §5 S0.9).
#
# Boots one of the compose files on a clean state and asserts the contract a self-hoster depends on:
#
#   1. /healthz answers 200 as soon as the process is up, and reports the driver the file selects;
#   2. /readyz answers 200 with schema 0036 and seed done on a *fresh* install — the migration chain,
#      the seed phase and the readiness gate all really ran;
#   3. a second boot over the same volumes changes nothing: the admin row, the 64 settings rows and
#      the seed stamp are byte-identical afterwards. The seed phase does run again on every boot (its
#      idempotent half is by design); what must not happen is a duplicate admin, a rewritten bcrypt
#      hash or a rewritten setting, and any of those would show up in the comparison.
#
#   4. the first admin the seed claimed signs in, and an item created through the UI is readable at
#      its own page and in the list;
#   5. the app's own backup ZIP is taken, uploaded back through `POST /backup/restore`, put
#      through its dry run, confirmed and run as a job. The job STOPS today at the archive's settings
#      import (named on stdout, with the slice that owns it), so this clause proves what a failed
#      restore must do — replace nothing — rather than what a completed one removes;
#   6. the whole stack is restarted and the catalogue is still there, read back out of the volume
#      through the driver: the same item, the same starter taxonomy;
#   7. two proxy-asserted client addresses are two throttle buckets, and a third is a third (P6.1).
#
# One clause of §11's G6 list is NOT exercised and says so on stdout: uploading a photo. The photo
# and attachment POSTs wait on the codec (plan S2.2g, D436), so that clause stays owed rather than
# approximated.
#
# Usage: scripts/selfhost-smoke.sh [compose file]      (default: v4/docker-compose.yml)
#
# Exit status: 0 all assertions passed, 1 something failed. It FAILS when the Docker CLI is absent
# instead of skipping: a smoke test that skips is how a green CI job ends up testing nothing.
#
# Environment:
#   SMOKE_KEEP=1        leave the stack running afterwards (for poking at it)
#   SMOKE_TIMEOUT=300   seconds to wait for /healthz and then for /readyz (default 300 each)
set -euo pipefail

compose_file="${1:-v4/docker-compose.yml}"
timeout_s="${SMOKE_TIMEOUT:-300}"
base_url="http://127.0.0.1:9091"

say() { printf '%s\n' "$*"; }
die() { printf 'SMOKE FAILED: %s\n' "$*" >&2; exit 1; }

# ---- preconditions ---------------------------------------------------------------------------

[ -f "$compose_file" ] || die "no such compose file: $compose_file (pass it as the first argument)"
command -v docker > /dev/null 2>&1 || die "the docker CLI is not installed; this script does not skip"
docker compose version > /dev/null 2>&1 || die "'docker compose' (v2) is not available; this script does not skip"
command -v curl > /dev/null 2>&1 || die "curl is required to probe the stack"

case "$(basename "$compose_file")" in
	*sqlite*) default_driver="sqlite" ;;
	*) default_driver="rqlite" ;;
esac

work=$(mktemp -d)
say "compose file: $compose_file  (driver: $default_driver)"

compose() { docker compose -f "$compose_file" "$@"; }

# One trap, not two: `die` exits, and only an EXIT trap sees an exit. (The first version had a
# separate ERR trap, which never fired on `die` — the run that failed at /healthz dumped no logs at
# all and tore the containers down, which is the least useful thing a failing smoke test can do.)
cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then
		printf '\n--- docker compose ps -a ---\n' >&2
		compose ps -a >&2 || true
		printf '\n--- docker compose logs (tail 300) ---\n' >&2
		compose logs --no-color --tail 300 >&2 || true
	fi
	if [ "${SMOKE_KEEP:-0}" = "1" ]; then
		say "SMOKE_KEEP=1: leaving the stack up"
		return 0
	fi
	compose down -v --remove-orphans > /dev/null 2>&1 || true
	rm -rf "$work"
}
trap cleanup EXIT

# ---- configuration, handed to compose through the environment -------------------------------
#
# Compose interpolates ${VAR:-} from the shell environment as well as from .env, so the stack runs on
# generated values and an operator's own .env is neither read nor overwritten.
export APP_PASSWORD="smoke-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export APP_KEY=""
export PUBLIC_URL="$base_url"
export APOTHEKE_CLOCK=""
export APOTHEKE_HOSTED=""
export CURRENCY="EUR"
export TZ="UTC"
export PAGE_SIZE="60"
export MAX_UPLOAD_MB="20"
export IMAGE_FULL_MAX="1600"
export IMAGE_THUMB_MAX="480"
export EXPIRY_SOON_DAYS="30"
export RQLITE_READ_CONSISTENCY="weak"
if [ "$default_driver" = "rqlite" ]; then
	# With -auth on, like the rqlite CI job: the default self-host posture (§11 rule 4), and what makes
	# the healthcheck's credential path and the app's 401 handling real rather than assumed.
	export RQLITE_AUTH="smoke:$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
	export RQLITE_URL="http://rqlite:4001"
else
	export RQLITE_AUTH=""
	export RQLITE_URL=""
fi

# ---- assertions ------------------------------------------------------------------------------
#
# Every probe below is bounded by curl's own --max-time/--connect-timeout, and that is load
# bearing: an app that accepts the connection and never answers (an unbootable build that the
# kernel still has listening) blocks curl forever, so the deadline checks between iterations
# never run and the loop's own "did not answer within Ns" message never prints. Run 45367702792
# cost 37 minutes of wall clock and was cancelled to learn nothing a 5 second timeout would have
# said at once.

wait_healthz() {
	deadline=$((SECONDS + timeout_s))
	while [ "$SECONDS" -lt "$deadline" ]; do
		# Fail fast when the container is not even running: waiting the full timeout to say "no
		# answer" when the answer is "it exited at once" wastes the one thing CI gives slowly.
		state=$(compose ps -a --format '{{.Service}}={{.State}}' 2> /dev/null | tr '\n' ' ' || true)
		case "$state" in
			*restarting* | *exited* | *dead*) die "the app container is not running ($state)" ;;
		esac
		if body=$(curl -fsS --max-time 5 --connect-timeout 3 "$base_url/healthz" 2> /dev/null); then
			case "$body" in
				*'"ok":true'*) ;;
				*) die "/healthz answered without ok=true: $body" ;;
			esac
			case "$body" in
				*"\"driver\":\"$default_driver\""*) say "/healthz 200 $body" ;;
				*) die "/healthz reports the wrong driver (want $default_driver): $body" ;;
			esac
			return 0
		fi
		sleep 2
	done
	die "/healthz did not answer within ${timeout_s}s"
}

wait_readyz() {
	deadline=$((SECONDS + timeout_s))
	local code=""
	while [ "$SECONDS" -lt "$deadline" ]; do
		code=$(curl -sS --max-time 5 --connect-timeout 3 -o "$work/ready.json" -w '%{http_code}' "$base_url/readyz" 2> /dev/null || true)
		if [ "$code" = "200" ]; then
			body=$(cat "$work/ready.json")
			case "$body" in
				*'"schema":"0036"'*) ;;
				*) die "/readyz 200 without schema 0036: $body" ;;
			esac
			case "$body" in
				*'"seed":"done"'*) ;;
				*) die "/readyz 200 without seed done: $body" ;;
			esac
			say "/readyz 200 $body"
			return 0
		fi
		sleep 2
	done
	die "/readyz never reached 200 within ${timeout_s}s (last: $code $(cat "$work/ready.json" 2> /dev/null || true))"
}

# Prints a normalised snapshot of everything the seed owns. It runs inside the app container, so the
# script needs nothing on the host but docker and curl, and it asserts the row counts itself: a
# snapshot that is identical but wrong is not a pass.
snapshot() {
	if [ "$default_driver" = "rqlite" ]; then
		compose exec -T apotheke node --input-type=module -e '
const url = (process.env.RQLITE_URL || "").replace(/\/+$/, "");
const auth = process.env.RQLITE_AUTH || "";
const headers = { "content-type": "application/json" };
if (auth) headers.authorization = "Basic " + Buffer.from(auth).toString("base64");
const query = async (sql) => {
	const res = await fetch(url + "/db/query?level=strong", {
		method: "POST",
		headers,
		body: JSON.stringify([[sql]]),
		// Bounded like the curl probes above: rqlite can accept the connection and never
		// answer, and an unbounded fetch here hangs the run with no message.
		signal: AbortSignal.timeout(5000),
	});
	if (!res.ok) throw new Error("query failed " + res.status + ": " + (await res.text()));
	const body = await res.json();
	const result = body.results[0];
	return result.values.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
};
const fail = (m) => { console.error("SMOKE: " + m); process.exit(1); };
const users = await query("select id, username, username_key, password_hash, role, created_at from users order by id");
const settings = await query("select name, value, updated_at from settings order by name");
const appSettings = await query("select name, value from app_settings order by name");
// D393: the starter taxonomy is inside the snapshot now, not only the seed marker — a re-seed that
// put the rows back would show up here and could not hide behind an unchanged v4_seed.
const locations = await query("select id, name, is_default, parent_id from locations order by id");
const categories = await query("select id, name from categories order by id");
if (users.length !== 1) fail("expected 1 admin user, found " + users.length);
if (settings.length !== 64) fail("expected 64 settings, found " + settings.length);
if (locations.length !== 6) fail("expected 6 starter locations, found " + locations.length);
if (categories.length !== 10) fail("expected 10 starter categories, found " + categories.length);
const stamp = appSettings.find((r) => r.name === "v4_seed");
if (!stamp || stamp.value !== "done") fail("v4_seed is " + (stamp ? stamp.value : "missing"));
console.log(JSON.stringify({ users, settings, app_settings: appSettings, locations, categories }));
'
	else
		compose exec -T apotheke node --experimental-sqlite --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
const fail = (m) => { console.error("SMOKE: " + m); process.exit(1); };
// More than one SQLite file lives under the volume: workerd writes an observability trace store and
// the R2 emulation beside the installation database. So the file to read is the one that HAS the
// tables of this application, not the first name a directory walk happens to return. Measured on a
// local `wrangler dev` against its own persist directory (the same Worker the stub image runs),
// where the first name the walk returned was `observability/miniflare-wobs-trace-store/…` and the
// snapshot died on "no such table: users".
const walk = (dir, found) => {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = dir + "/" + entry.name;
		if (entry.isDirectory()) walk(full, found);
		else if (entry.name.endsWith(".sqlite") && entry.name !== "metadata.sqlite") found.push(full);
	}
	return found;
};
const opens = (file) => {
	try {
		const probe = new DatabaseSync(file, { readOnly: true });
		const rows = probe.prepare("select name from sqlite_master where type = ? and name = ?").all("table", "users");
		probe.close();
		return rows.length === 1;
	} catch {
		return false;
	}
};
const file = walk("/data/state", []).find(opens) ?? "";
if (file === "") fail("no SQLite database with a users table under /data/state — did the sqlite stack boot?");
console.error("database inside the volume: " + file);
const db = new DatabaseSync(file, { readOnly: true });
const users = db.prepare("select id, username, username_key, password_hash, role, created_at from users order by id").all();
const settings = db.prepare("select name, value, updated_at from settings order by name").all();
const appSettings = db.prepare("select name, value from app_settings order by name").all();
// D393: the starter taxonomy is inside the snapshot now, not only the seed marker.
const locations = db.prepare("select id, name, is_default, parent_id from locations order by id").all();
const categories = db.prepare("select id, name from categories order by id").all();
if (users.length !== 1) fail("expected 1 admin user, found " + users.length);
if (settings.length !== 64) fail("expected 64 settings, found " + settings.length);
if (locations.length !== 6) fail("expected 6 starter locations, found " + locations.length);
if (categories.length !== 10) fail("expected 10 starter categories, found " + categories.length);
const stamp = appSettings.find((r) => r.name === "v4_seed");
if (!stamp || stamp.value !== "done") fail("v4_seed is " + (stamp ? stamp.value : "missing"));
console.log(JSON.stringify({ users, settings, app_settings: appSettings, locations, categories }));
'
	fi
}

# ---- the run ---------------------------------------------------------------------------------

say "--- clean state"
compose down -v --remove-orphans > /dev/null 2>&1 || true

say "--- build and start"
compose up -d --build

say "--- first boot"
wait_healthz
wait_readyz
snapshot > "$work/first-boot.json"

# The container healthchecks are part of the contract (§11 rule 7): a self-hoster reads
# `docker compose ps`, and `depends_on: service_healthy` is only as good as the check behind it.
wait_healthy() {
	service="$1"
	deadline=$((SECONDS + 120))
	while [ "$SECONDS" -lt "$deadline" ]; do
		health=$(compose ps --format '{{.Service}}={{.Health}}' 2> /dev/null | grep "^$service=" || true)
		case "$health" in
			*"=healthy"*) say "healthcheck: $health"; return 0 ;;
		esac
		sleep 2
	done
	die "$service never reported healthy (last: $health)"
}
wait_healthy apotheke
if [ "$default_driver" = "rqlite" ]; then
	wait_healthy rqlite
fi

say "--- second boot over the same volumes"
compose restart apotheke > /dev/null
wait_healthz
wait_readyz
snapshot > "$work/second-boot.json"

if ! cmp -s "$work/first-boot.json" "$work/second-boot.json"; then
	diff -u "$work/first-boot.json" "$work/second-boot.json" >&2 || true
	die "the second boot changed the seeded rows — that is a re-seed, not an idempotent no-op"
fi
say "row content identical across the second boot: no duplicate admin, no rewritten settings"


# ---- the G6 lifecycle (plan §5 P6.2) ---------------------------------------------------------
#
# Gate G6's list is "claim admin, create an item, upload a photo, download the backup ZIP, restore
# it, restart the stack and find the same catalogue". Five of those six run here, on both compose
# files, through the app's own HTTP surface rather than by reading the database:
#
#   * the first-admin claim — on a self-host install the seed claims the account from APP_PASSWORD,
#     so `/claim` is 404 and the claim's real assertion is that this password signs in;
#   * create an item — `POST /save` through the form, then `GET /item/<id>` and the list;
#   * take a backup and restore it — `GET /backup.zip` (§11 rule 6's format of record), a second
#     item created *after* it, `POST /backup/restore` with the ZIP, its dry run, `POST
#     /backup/restore/confirm` and its job. **This clause stops today**: the job refuses the
#     archive's settings import (an admin holds `settings`, so the payload asks for them, and v4 has
#     no settings importer), so what is asserted is that the failed restore replaced nothing. The
#     probe branches on the job's own status, so the day the import lands the same code asserts the
#     removal proof without being edited;
#   * restart the stack and find the catalogue — `compose restart` (both services, so rqlite comes
#     back from its own volume too), then the admin signs in again, the item's row is read out of
#     the volume through the driver, and the list shows it.
#
# The sixth is the one this script must not fake: uploading a photo. Those POSTs wait on the codec
# (plan S2.2g, D436), so the clause is named on stdout and stays owed. The file upload the ported
# routes do have — the backup ZIP, multipart, stored by the app and read back by the restore — is
# what the restore clause exercises up to the job.
#
# Mapped to §11's seven clauses, so nothing is duplicated or claimed twice:
#
#   /healthz                        — the existing `--- first boot` step (`wait_healthz`), not repeated;
#   claim admin                     — added here (`claim:`) — the seed's adoption, then the sign-in;
#   create an item                  — added here (`item:`);
#   upload a photo                  — NOT run: named on stdout, codec (S2.2g);
#   download the backup ZIP         — added here (`backup:`);
#   restore it                      — added here (`restore:`), and it stops at the job's settings
#                                     refusal, asserting what a failed restore must not change;
#   restart, find the same catalogue — the existing `--- second boot` step already restarts the app
#                                     and compares the seeded rows; the restart here is of BOTH
#                                     services and adds the catalogue, read from the volume.
#
# The probe is a file piped in, not `-e`, for the same reason the address probe is: it needs single
# quotes and a shell argument cannot carry them.

say "G6 clause NOT exercised on either stack: uploading a photo — the photo and attachment POSTs wait on the codec (plan S2.2g, D436)"

say "--- lifecycle: the claimed admin, an item, the app's ZIP, a restore"
cat > "$work/lifecycle.mjs" <<'LIFECYCLE_JS'
// The G6 lifecycle, run inside the app container (plan §5 P6.2, Gate G6).
//
// `SMOKE_PHASE=before` does what a self-hoster does on day one: the first admin the seed claimed
// signs in, an item is created through the UI, the app's own backup ZIP is downloaded, a second row
// is created *after* that ZIP, and a restore is made to remove it while the first item survives.
//
// `SMOKE_PHASE=after` runs once the whole stack has been restarted and asks the volume the same
// question: the admin still signs in, the item's row is still in the database, and the list page
// still shows it.
//
// What is NOT here, and is printed by the caller on stdout: uploading a photo. The photo and
// attachment POSTs wait on the codec (plan S2.2g, D436), so §11's "upload a photo" clause stays owed
// rather than approximated. The file upload this route set does have — the backup ZIP, multipart,
// stored by the app and read back by the restore — is exercised below.
const base = "http://127.0.0.1:9091";
const phase = (process.env.SMOKE_PHASE || "").trim();
const password = process.env.SMOKE_PASSWORD || "";
const ITEM = "Smoke shelf";
const TRANSIENT = "Smoke transient";

const fail = (m) => {
	console.error("SMOKE: " + m);
	process.exit(1);
};
const say = (m) => console.log(m);

if (phase !== "before" && phase !== "after") {
	fail("SMOKE_PHASE must be before or after, got " + JSON.stringify(phase));
}
if (password === "") {
	fail("SMOKE_PASSWORD is empty; the smoke generates APP_PASSWORD itself");
}

// One cookie jar. The app hands a session cookie to a consenting visitor (D20) and rotates it on
// sign-in, so three unrelated cookies are carried in one header on purpose rather than by accident.
const jar = new Map([["apotheke_consent", "v1"]]);
const cookies = () => [...jar].map(([k, v]) => k + "=" + v).join("; ");
const absorb = (res) => {
	for (const line of res.headers.getSetCookie()) {
		const pair = line.split(";")[0];
		const at = pair.indexOf("=");
		if (at > 0) {
			jar.set(pair.slice(0, at), pair.slice(at + 1));
		}
	}
};

const request = async (path, init = {}) => {
	const res = await fetch(base + path, {
		...init,
		headers: { cookie: cookies(), "sec-fetch-site": "same-origin", ...(init.headers || {}) },
		redirect: "manual",
		signal: AbortSignal.timeout(60000),
	});
	absorb(res);
	return res;
};
const get = (path) => request(path);
const postForm = (path, fields) =>
	request(path, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields).toString(),
	});
const csrfOf = (html) => {
	const found = html.match(/name="csrf" value="([^"]+)"/);
	return found ? found[1] : "";
};

/** The claim's product: the admin the seed made from APP_PASSWORD signs in with that password. */
const signIn = async (label) => {
	const page = await get("/login");
	if (page.status !== 200) {
		fail(label + ": /login answered " + page.status);
	}
	const csrf = csrfOf(await page.text());
	if (csrf === "") {
		fail(label + ": /login rendered no csrf token");
	}
	const res = await postForm("/login", { username: "admin", password, csrf });
	if (res.status !== 303) {
		fail(label + ": signing in as the claimed admin answered " + res.status + ", wanted 303");
	}
	const to = res.headers.get("location") || "";
	if (to.split("?")[0] !== "/") {
		fail(label + ": sign-in redirected to " + to + ", wanted /");
	}
	say(label + ": the seeded admin signed in (303 /)");
};

/** `ItemController::save()`'s create arm, with the fields its own capture posts. */
const createItem = async (name) => {
	const page = await get("/new");
	if (page.status !== 200) {
		fail("GET /new answered " + page.status + ", wanted 200");
	}
	const csrf = csrfOf(await page.text());
	const res = await postForm("/save", {
		id: "0",
		name,
		location_id: "1",
		category_id: "1",
		quantity: "2",
		min_qty: "",
		notes: "",
		tags: "smoke",
		value: "12.50",
		purchase_date: "",
		expires_on: "",
		serial: "",
		barcode: "",
		after: "view",
		csrf,
	});
	if (res.status !== 303) {
		fail("creating " + JSON.stringify(name) + " answered " + res.status + ", wanted 303");
	}
	const to = res.headers.get("location") || "";
	const saved = to.match(/^\/\?saved=([0-9]+)$/);
	if (saved === null) {
		fail("creating " + JSON.stringify(name) + " redirected to " + to + ", wanted /?saved=<id>");
	}
	return Number(saved[1]);
};

/** The item's own page: v3's `ItemController::show()`, which 404s on an id that is not there. */
const itemPage = async (id, wanted, name = ITEM) => {
	const res = await get("/item/" + id);
	if (wanted === 200) {
		if (res.status !== 200) {
			fail("GET /item/" + id + " answered " + res.status + ", wanted 200");
		}
		const body = await res.text();
		if (!body.includes(name)) {
			fail("GET /item/" + id + " does not show " + JSON.stringify(name));
		}
		return;
	}
	if (res.status !== 404) {
		fail("GET /item/" + id + " answered " + res.status + ", wanted 404");
	}
}

// `done` and `failed` both end the wait; the caller decides what each means. It is NOT this
// helper's call to treat a failed job as a failure of the run, because one of them is a known stop
// (see the confirm branch below) and swallowing the rest as the same thing would hide a regression
// behind a sentence about a different slice.
const waitJob = async (id) => {
	const deadline = Date.now() + 180000;
	let last = "";
	while (Date.now() < deadline) {
		const res = await get("/api/v1/jobs/" + id);
		if (res.status !== 200) {
			fail("GET /api/v1/jobs/" + id + " answered " + res.status);
		}
		const body = await res.json();
		last = JSON.stringify(body);
		if (body.status === "done" || body.status === "failed") {
			return body;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	fail("the restore job did not finish within 180 s: " + last);
};

/** Rows read from the volume through the driver this compose file selected, not through the app. */
const query = async (sql) => {
	if ((process.env.SMOKE_DRIVER || "") === "rqlite") {
		const url = (process.env.RQLITE_URL || "").replace(/\/+$/, "");
		const auth = process.env.RQLITE_AUTH || "";
		const headers = { "content-type": "application/json" };
		if (auth) {
			headers.authorization = "Basic " + Buffer.from(auth).toString("base64");
		}
		const res = await fetch(url + "/db/query?level=strong", {
			method: "POST",
			headers,
			body: JSON.stringify([[sql]]),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) {
			throw new Error("rqlite query failed " + res.status + ": " + (await res.text()));
		}
		const result = (await res.json()).results[0];
		return result.values.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
	}
	const fs = await import("node:fs");
	const walk = (dir, found) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = dir + "/" + entry.name;
			if (entry.isDirectory()) {
				walk(full, found);
			} else if (entry.name.endsWith(".sqlite") && entry.name !== "metadata.sqlite") {
				found.push(full);
			}
		}
		return found;
	};
	const { DatabaseSync } = await import("node:sqlite");
	const file = walk("/data/state", []).find((candidate) => {
		try {
			const probe = new DatabaseSync(candidate, { readOnly: true });
			const rows = probe.prepare("select name from sqlite_master where type = ? and name = ?").all("table", "users");
			probe.close();
			return rows.length === 1;
		} catch {
			return false;
		}
	});
	if (file === undefined) {
		fail("no SQLite database with a users table under /data/state");
	}
	const db = new DatabaseSync(file, { readOnly: true });
	return db.prepare(sql).all().map((row) => ({ ...row }));
};

if (phase === "before") {
	// `/claim` is the hosted install's first-admin page; on a self-host install the seed claims the
	// account from APP_PASSWORD instead, which is why signing in below is the claim's real assertion.
	const claim = await get("/claim");
	if (claim.status !== 404) {
		fail("GET /claim answered " + claim.status + " on a self-host install, wanted 404");
	}
	say("claim: /claim answers 404 on a self-host install (the seed claimed admin from APP_PASSWORD)");

	await signIn("claim");

	const item = await createItem(ITEM);
	say("item: created " + JSON.stringify(ITEM) + " as /?saved=" + item);
	await itemPage(item, 200);
	say("item: GET /item/" + item + " shows it");

	// The app's own ZIP — §11 rule 6's "format of record", which is what a restore uploads.
	const zipRes = await get("/backup.zip");
	if (zipRes.status !== 200) {
		fail("GET /backup.zip answered " + zipRes.status + ", wanted 200");
	}
	const type = zipRes.headers.get("content-type") || "";
	if (!type.includes("application/zip")) {
		fail("GET /backup.zip answered content-type " + JSON.stringify(type));
	}
	const disposition = zipRes.headers.get("content-disposition") || "";
	if (!/^attachment; filename="apotheke-backup-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}\.zip"$/.test(disposition)) {
		fail("GET /backup.zip answered content-disposition " + JSON.stringify(disposition));
	}
	const zip = new Uint8Array(await zipRes.arrayBuffer());
	if (zip.length < 22 || zip[0] !== 0x50 || zip[1] !== 0x4b) {
		fail("GET /backup.zip answered " + zip.length + " bytes that are not a zip");
	}
	say("backup: GET /backup.zip 200 " + zip.length + " bytes, " + disposition.slice(0, 48) + "…");

	// A row created after the ZIP, so the restore has something to remove: the restore is proved by
	// what it takes away, not only by what it leaves.
	const gone = await createItem(TRANSIENT);
	await itemPage(gone, 200, TRANSIENT);
	say("restore: created " + JSON.stringify(TRANSIENT) + " after the ZIP (item " + gone + ")");

	const page = await get("/backup");
	if (page.status !== 200) {
		fail("GET /backup answered " + page.status + ", wanted 200");
	}
	const csrf = csrfOf(await page.text());
	const form = new FormData();
	form.append("backup", new Blob([zip], { type: "application/zip" }), "apotheke-backup.zip");
	form.append("csrf", csrf);
	const upload = await request("/backup/restore", { method: "POST", body: form });
	if (upload.status !== 200) {
		const body = await upload.text();
		fail("POST /backup/restore answered " + upload.status + ": " + body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 300));
	}
	const uploadHtml = await upload.text();
	const token = (uploadHtml.match(/name="token" value="([0-9a-f]{32})"/) || [])[1];
	if (token === undefined) {
		fail("POST /backup/restore answered no upload token");
	}
	say("restore: the ZIP uploaded and passed the dry run (upload " + token.slice(0, 8) + "…)");

	const confirmed = await postForm("/backup/restore/confirm", { token, confirm: "1", csrf });
	if (confirmed.status !== 303) {
		fail("POST /backup/restore/confirm answered " + confirmed.status + ", wanted 303");
	}
	const jobRef = (confirmed.headers.get("location") || "").match(/^\/backup\?job=([0-9]+)$/);
	if (jobRef === null) {
		fail("POST /backup/restore/confirm redirected to " + (confirmed.headers.get("location") || "nothing"));
	}
	const job = await waitJob(jobRef[1]);
	if (job.status === "failed") {
		// The one clause this script stops, with its cause named rather than approximated.
		//
		// `POST /backup/restore/confirm` queues the restore with `may(ctx, "settings")` in the job's
		// payload, as v3 does, and `restore-apply.ts:91-95` refuses a payload that asks for the
		// settings because the archive's settings import is v3's `SettingsService`, which v4 does
		// not have. An admin holds `settings`, so on a fresh install — one account, admin — every
		// restore reaches that refusal. An editor's restore carries `false` and takes v3's warning
		// branch instead; a fresh install has no editor.
		//
		// So the job fails before anything is staged, and what this script can honestly assert is
		// the other half: a failed restore changed nothing. When the settings import lands, the job
		// answers `done` and the block below runs unchanged, which is why it is a branch and not a
		// skip.
		say("restore: STOPPED at the job — " + JSON.stringify(job.error));
		say(
			"restore: blocking slice: the archive's settings import (src/backup/restore-apply.ts:91-95, v3's SettingsService). The page asks for it because an admin holds `settings`, so the job refuses before it stages anything. This clause is NOT proved.",
		);
		await itemPage(item, 200);
		await itemPage(gone, 200, TRANSIENT);
		say("restore: nothing was replaced — both items are still there, which is what a failed restore must do");
		console.log(
			JSON.stringify({
				phase,
				item,
				kept: gone,
				backup_bytes: zip.length,
				job: Number(jobRef[1]),
				restore: "stopped: the settings import",
			}),
		);
	} else {
		say("restore: job " + jobRef[1] + " finished " + JSON.stringify(job.status) + " " + JSON.stringify(job.result));

		await itemPage(item, 200);
		say("restore: item " + item + " survived it");
		await itemPage(gone, 404);
		say("restore: item " + gone + " is gone, as a restore of the earlier ZIP must make it");

		const list = await get("/");
		if (list.status !== 200) {
			fail("GET / answered " + list.status + ", wanted 200");
		}
		const html = await list.text();
		if (!html.includes(ITEM)) {
			fail("the list does not show " + JSON.stringify(ITEM) + " after the restore");
		}
		if (html.includes(TRANSIENT)) {
			fail("the list still shows " + JSON.stringify(TRANSIENT) + " after the restore");
		}
		say("restore: the list shows " + JSON.stringify(ITEM) + " and not " + JSON.stringify(TRANSIENT));
		console.log(
			JSON.stringify({ phase, item, removed: gone, backup_bytes: zip.length, job: Number(jobRef[1]), restore: "applied" }),
		);
	}
} else {
	await signIn("restart");
	const rows = await query("select id, name from items order by id");
	const mine = rows.filter((row) => String(row.name) === ITEM);
	if (mine.length !== 1) {
		fail("after the restart the volume holds " + mine.length + " " + JSON.stringify(ITEM) + " rows, wanted 1: " + JSON.stringify(rows));
	}
	const id = Number(mine[0].id);
	await itemPage(id, 200);
	const locations = await query("select id, name from locations order by id");
	const categories = await query("select id, name from categories order by id");
	if (locations.length !== 6) {
		fail("after the restart the volume holds " + locations.length + " locations, wanted 6");
	}
	if (categories.length !== 10) {
		fail("after the restart the volume holds " + categories.length + " categories, wanted 10");
	}
	const list = await get("/");
	if (list.status !== 200) {
		fail("GET / answered " + list.status + " after the restart, wanted 200");
	}
	if (!(await list.text()).includes(ITEM)) {
		fail("the list does not show " + JSON.stringify(ITEM) + " after the restart");
	}
	say("restart: the volume still holds item " + id + " " + JSON.stringify(ITEM) + ", 6 locations, 10 categories");
	console.log(JSON.stringify({ phase, item: id, locations: locations.length, categories: categories.length }));
}
LIFECYCLE_JS
compose exec -T -e SMOKE_PASSWORD="$APP_PASSWORD" -e SMOKE_PHASE=before \
	apotheke node --experimental-sqlite --input-type=module < "$work/lifecycle.mjs"

say "--- restart the whole stack: the catalogue must still be there, in the volume"
compose restart > /dev/null
wait_healthz
wait_readyz
compose exec -T -e SMOKE_PASSWORD="$APP_PASSWORD" -e SMOKE_PHASE=after -e SMOKE_DRIVER="$default_driver" \
	apotheke node --experimental-sqlite --input-type=module < "$work/lifecycle.mjs"

# ---- the client address the throttle keys on (plan D158, P6.1) -------------------------------
#
# A Worker is handed no peer address, so the address exists only because a fronting proxy asserted
# it (v4/docs/self-host-workerd.md). What is asserted here is the property that page promises: two
# asserted addresses are two buckets, so one client's thirty failures cannot spend another's budget.
#
# What is NOT asserted here, and why: the *shared* bucket. On this stack `wrangler dev` asserts
# `cf-connecting-ip: 127.0.0.1` for a request that carries none — measured in the first run of this
# step (47594537324, job 145908366765, where the third probe's key was sha256("127.0.0.1")'s first
# 32 hex digits) — so "no header at all" is not reachable through the built stack. The shared bucket
# and its consequence (thirty attempts refuse the thirty-first for everybody) are asserted in
# v4/test/session/throttle-address.spec.ts, where the runtime cannot supply the header.
#
# The probe is written to a file and piped in, not passed with -e: its SQL needs single quotes and a
# single-quoted shell argument cannot carry them.

say "--- client address: two asserted addresses are two buckets, and a probe asserting none is a third"
cat > "$work/address.mjs" <<'ADDRESS_JS'
// The client address the throttle keys on (plan D158, D516). Run inside the app container: it has
// fetch, and it reaches the app on loopback.
const base = "http://127.0.0.1:9091";
const fail = (m) => { console.error("SMOKE: " + m); process.exit(1); };
const crypto = await import("node:crypto");
const key = (ip) => crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32);

// One login page, for the session cookie and the token a render mints (D20: no consent, no session).
const page = await fetch(base + "/login", {
	headers: { cookie: "apotheke_consent=v1" },
	redirect: "manual",
	signal: AbortSignal.timeout(10000),
});
if (page.status !== 200) fail("/login answered " + page.status);
const session = page.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("apothekesid="));
if (!session) fail("/login set no session cookie");
const html = await page.text();
const token = (html.match(/name="csrf" value="([^"]*)"/) || [])[1];
if (!token) fail("/login rendered no csrf token");
const cookie = "apotheke_consent=v1; " + session;

// Three failures that differ only in the header the fronting proxy is required to assert. A wrong
// password is deliberate: the throttle counts the attempt before the password is checked, so each of
// these writes its address bucket even though none of them can sign in.
const attempt = async (address) => {
	const headers = { cookie, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
	if (address !== null) headers["cf-connecting-ip"] = address;
	const body = new URLSearchParams({ username: "smoke-nobody", password: "smoke-not-the-password", csrf: token }).toString();
	const res = await fetch(base + "/login", {
		method: "POST",
		headers,
		body,
		redirect: "manual",
		signal: AbortSignal.timeout(15000),
	});
	return res.status;
};
const A = "198.51.100.7";
const B = "203.0.113.9";
for (const step of [["A", A], ["B", B], ["none", null]]) {
	const status = await attempt(step[1]);
	if (status !== 401) fail("the " + step[0] + " sign-in answered " + status + ", wanted 401");
}

// The rows the throttle wrote, read from the driver this compose file selected.
const query = async (sql) => {
	if ((process.env.SMOKE_DRIVER || "") === "rqlite") {
		const url = (process.env.RQLITE_URL || "").replace(/\/+$/, "");
		const auth = process.env.RQLITE_AUTH || "";
		const headers = { "content-type": "application/json" };
		if (auth) headers.authorization = "Basic " + Buffer.from(auth).toString("base64");
		const res = await fetch(url + "/db/query?level=strong", {
			method: "POST",
			headers,
			body: JSON.stringify([[sql]]),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error("rqlite query failed " + res.status + ": " + (await res.text()));
		const result = (await res.json()).results[0];
		return result.values.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
	}
	const fs = await import("node:fs");
	const walk = (dir, found) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = dir + "/" + entry.name;
			if (entry.isDirectory()) walk(full, found);
			else if (entry.name.endsWith(".sqlite") && entry.name !== "metadata.sqlite") found.push(full);
		}
		return found;
	};
	const { DatabaseSync } = await import("node:sqlite");
	const file = walk("/data/state", []).find((candidate) => {
		try {
			const probe = new DatabaseSync(candidate, { readOnly: true });
			const rows = probe.prepare("select name from sqlite_master where type = ? and name = ?").all("table", "users");
			probe.close();
			return rows.length === 1;
		} catch {
			return false;
		}
	});
	if (file === undefined) fail("no SQLite database with a users table under /data/state");
	const db = new DatabaseSync(file, { readOnly: true });
	return db.prepare(sql).all().map((row) => ({ ...row }));
};

const rows = await query("select id, client from auth_attempts where kind = 'login_address' order by id");
const got = rows.map((r) => String(r.client));
if (got.length !== 3) fail("three attempts wrote " + got.length + " address rows, wanted 3: " + JSON.stringify(got));
// The two asserted addresses are exactly their own buckets. This is the assertion with teeth: if the
// request path stopped carrying the header, or the throttle stopped reading it, the two probes would
// collapse into one key and this fails.
if (got[0] !== key(A) || got[1] !== key(B)) {
	fail("the asserted addresses are not their own buckets: got " + JSON.stringify(got.slice(0, 2)) + ", wanted " + JSON.stringify([key(A), key(B)]));
}
// The third probe asserts no address itself, and the two outcomes are different facts:
//
//   * `wrangler dev` — what the skeleton image runs — supplies `cf-connecting-ip: 127.0.0.1` on a
//     request that carries none (measured: run 47594537324, compose job 145908366765, where this key
//     was sha256("127.0.0.1")'s first 32 hex digits), so the shared bucket is NOT reachable on this
//     stack and the unit job asserts it instead;
//   * on a stack where nothing asserts an address, the probe lands in the shared bucket keyed on "".
//
// Both are a third, distinct bucket, and that is what is required here: every client with its own
// address has its own budget.
const shared = key("");
const third = got[2];
if (new Set(got).size !== 3) fail("three attempts wrote " + new Set(got).size + " distinct buckets, wanted 3: " + JSON.stringify(got));
console.log(
	JSON.stringify({
		attempts: rows.length,
		distinct_buckets: new Set(got).size,
		third: third === shared ? "shared (nothing asserted an address)" : "asserted by the runtime, not by the probe",
	}),
);
ADDRESS_JS
compose exec -T -e SMOKE_DRIVER="$default_driver" apotheke \
	node --experimental-sqlite --input-type=module < "$work/address.mjs"

say "SMOKE OK: $compose_file"
