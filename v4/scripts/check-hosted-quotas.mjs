// Exercise production bindings exclusively against disposable local D1/R2 and a local DO.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "@playwright/test";

const root = resolve(import.meta.dirname, "..");
const template = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
const password = randomUUID();
const dir = await mkdtemp(join(tmpdir(), "apotheke-quotas-"));
const config = join(dir, "wrangler.json");
async function run(policy, expected, exercise) {
	const listener = createServer().listen(0, "127.0.0.1");
	await once(listener, "listening");
	const { port } = listener.address();
	await new Promise((resolve) => listener.close(resolve));
	await writeFile(
		config,
		JSON.stringify({
			...template,
			main: join(root, template.main),
			vars: { ...template.vars, APOTHEKE_LIMITS: policy },
		}),
	);
	const proc = spawn(
		join(root, "node_modules/.bin/wrangler"),
		[
			"dev",
			"--local",
			"--config",
			config,
			"--ip",
			"127.0.0.1",
			"--port",
			String(port),
			"--inspector-port",
			"0",
			"--persist-to",
			join(dir, "state"),
			"--show-interactive-dev-session=false",
		],
		{ cwd: root, detached: true, stdio: "ignore" },
	);
	const api = await request.newContext({
		baseURL: "http://127.0.0.1:" + port,
		maxRedirects: 0,
		storageState: {
			cookies: [
				{
					name: "apotheke_consent",
					value: "v1",
					domain: "127.0.0.1",
					path: "/",
					expires: -1,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [],
		},
	});
	try {
		let ready;
		for (let n = 0; n < 240; n++) {
			assert.equal(proc.exitCode, null, "local Wrangler exited");
			try {
				ready = await api.get("/readyz");
				break;
			} catch {
				await sleep(500);
			}
		}
		assert.equal(ready?.status(), expected, "readiness");
		if (!exercise) return;
		const csrf = async (path) => {
			const page = await api.get(path);
			assert.equal(page.status(), 200, path);
			return (await page.text()).match(/name="csrf" value="([^"]+)"/)[1];
		};
		const login = await api.post("/login", {
			form: { csrf: await csrf("/login"), username: "admin", password },
		});
		assert.equal(login.headers().location, "/");
		await exercise(api, csrf);
	} finally {
		await api.dispose();
		if (proc.exitCode === null) {
			const exited = once(proc, "exit");
			process.kill(-proc.pid, "SIGTERM");
			await exited;
		}
	}
}
try {
	await writeFile(
		join(dir, ".dev.vars"),
		"APP_PASSWORD=" + password + "\nAPP_KEY=" + randomBytes(32).toString("base64") + "\n",
		{ mode: 0o600 },
	);
	const limits = { ok: true, limits: { items: { hard: 1 }, photos: { hard: 1 }, users: { hard: 1 } } };
	await run(undefined, 503);
	await run(limits, 200, async (api, csrf) => {
		const token = await csrf("/new");
		const save = () =>
			api.post("/save", {
				form: { csrf: token, name: "quota probe", quantity: "1", location_id: "1", category_id: "1" },
			});
		const first = await save();
		assert.equal(first.status(), 303, "first save");
		const second = await save();
		assert.equal(second.status(), 422, "second save");
		assert.match(await second.text(), /Your plan allows 1 items/);
		const added = await api.post("/settings/users", {
			form: {
				csrf: await csrf("/settings/security"),
				username: "second",
				role: "viewer",
				new: password,
				confirm: password,
			},
		});
		assert.equal(added.status(), 422, "second user");
		assert.match(await added.text(), /Your plan allows 1 user accounts/);
	});
	await run({ ok: true, limits: { items: { hard: -1 } } }, 503);
	await run({ ...limits, limits: { ...limits.limits, items: { hard: 2 } } }, 200, async (api, csrf) => {
		const token = await csrf("/new");
		const save = () =>
			api.post("/save", {
				form: { csrf: token, name: "after restart", quantity: "1", location_id: "1", category_id: "1" },
			});
		assert.equal((await save()).status(), 303);
		assert.equal((await save()).status(), 422);
	});
	console.log("PASS: fail-closed boot, hosted item and user limits, policy change after restart");
} finally {
	await rm(dir, { recursive: true, force: true });
}
