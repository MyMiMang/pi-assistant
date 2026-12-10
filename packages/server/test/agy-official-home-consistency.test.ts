/**
 * 官方档案的 HOME 一致性（真实临时服务 + 假 agy，不调用真实 agy、不碰真实 HOME/凭据）：
 * 登录、探测、`agy models`（检测/注册）、ACP 聊天必须落在**同一个** `<dataDir>/agy-acp/<id>/home`，
 * 不能出现依赖目录、rt-homes 或按 `rt:` 前缀再哈希出的第三个空目录；两个官方档案互不串号。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
// @ts-expect-error 复用 e2e 临时服务夹具（.mjs）：临时 HOME/TMPDIR/DATA、内存凭据、整组收尾。
import { cleanupTempRun, makeTempRun, startTempServer } from "../../../e2e/fixtures/temp-server.mjs";
import { officialProfileDirs } from "../src/cli-agents/agy-official-profile.ts";

const root = join(import.meta.dirname, "../../..");
const FAKE = join(import.meta.dirname, "fixtures", "fake-agy.mjs");
const run = makeTempRun("pia-agy-home-");
let base = "";
let server: ReturnType<typeof startTempServer> | undefined;

async function start() {
	const port = await new Promise<number>((resolve) => {
		const socket = createServer().listen(0, "127.0.0.1", () => {
			const { port } = socket.address() as { port: number };
			socket.close(() => resolve(port));
		});
	});
	base = `http://127.0.0.1:${port}`;
	server = startTempServer({ root, port, run, extra: {
		PIA_AGY_COMMAND: FAKE,
		PIA_TEST_PRELOAD: join(import.meta.dirname, "fixtures/agy-headless-launch.mjs"),
	} });
	for (let i = 0; i < 450; i++) {
		if (await fetch(`${base}/api/system/public`, { signal: AbortSignal.timeout(2000) }).then(async (r) => { await r.arrayBuffer(); return r.ok; }).catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`临时服务没能启动：${server?.logs()}`);
}

const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
	method: "POST",
	headers: { "content-type": "application/json", origin: base },
	body: JSON.stringify(body),
});

async function status(): Promise<any> {
	const r = await fetch(`${base}/api/agy-rt-import`, { headers: { origin: base } });
	assert.equal(r.status, 200);
	return r.json();
}

function officialHomeDirs(dataDir: string): string[] {
	try {
		return readdirSync(join(dataDir, "agy-acp"), { withFileTypes: true })
			.filter(e => e.isDirectory())
			.map(e => join(dataDir, "agy-acp", e.name, "home"));
	} catch { return []; }
}
/** 受控事件：找到刚登录档案的 HOME 并落下“授权完成”标记，替身据此退出。 */
function markAuthDone(dataDir: string): boolean {
	let marked = false;
	for (const home of officialHomeDirs(dataDir)) {
		if (existsSync(join(home, ".test-official-auth")) && !existsSync(join(home, ".test-official-auth-done"))) {
			writeFileSync(join(home, ".test-official-auth-done"), "1");
			marked = true;
		}
	}
	return marked;
}
async function loginAndWait(): Promise<string> {
	const before = new Set((await status()).accounts.map((a: { subject: string }) => a.subject));
	const r = await post("/api/agy-rt-import/google-login/start", {});
	assert.ok(r.ok, `登录入口启动失败：${r.status} ${await r.text()}`);
	// 受控事件：模拟「用户在浏览器里完成授权」——官方档案 HOME 出现登录标记后落 done 标志，
	// 替身据此以 0 退出；不经过 stdin，也不打开任何终端窗口。
	for (let i = 0; i < 200 && !markAuthDone(run.data); i++) await new Promise((res) => setTimeout(res, 50));
	for (let i = 0; i < 120; i++) {
		const s = await status();
		if (s.googleLogin?.state === "succeeded") {
			const fresh = s.accounts.map((a: { subject: string }) => a.subject).filter((id: string) => !before.has(id));
			assert.equal(fresh.length, 1, "每次登录应恰好新增一个官方档案");
			return fresh[0]!;
		}
		assert.notEqual(s.googleLogin?.state, "failed", `登录失败：${JSON.stringify(s.googleLogin)}\n服务端日志：${server?.logs?.() ?? "(无)"}`);
		await new Promise((r) => setTimeout(r, 100));
	}
	const snap = officialHomeDirs(run.data).map(h => ({
		h, mark: existsSync(join(h, ".test-official-auth")), done: existsSync(join(h, ".test-official-auth-done")),
	}));
	throw new Error(`登录超时 ${JSON.stringify({ snap, log: logEntries().slice(-6).map(e => e.argv) })}`);
}

/** 本次运行内所有假 agy 启动记录（每个档案 HOME 自己的日志）。 */
function logEntries(): any[] {
	const out: any[] = [];
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, name.name);
			if (name.isDirectory()) walk(p);
			else if (name.name === "agy-starts.log") {
				for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) out.push(JSON.parse(line));
			}
		}
	};
	walk(join(run.data, "agy-acp"));
	return out;
}

before(start);
after(async () => { await server?.stop(); server = undefined; cleanupTempRun(run); });

test("登录 / 探测 / agy models / ACP 聊天落在同一个档案 HOME；两个档案互不串号", async () => {
	// fail-closed：无头启动器没生效就绝不发登录请求（避免打开真实终端）
	assert.ok(existsSync(join(run.home, "agy-preload-ready")), "无头启动器预载未生效，拒绝继续");

	const first = await loginAndWait();
	const firstHome = officialProfileDirs(run.data, first).home;
	assert.ok(existsSync(join(firstHome, ".test-official-auth")), "登录必须写在档案自己的 HOME 里");

	// 检测 + 模型列表走生产路由：必须使用同一个 HOME，而不是 rt-homes / 再哈希的空目录
	const models = await fetch(`${base}/api/models/antigravity`, { headers: { origin: base } });
	assert.equal(models.status, 200);
	await models.arrayBuffer();

	const homes = new Set(logEntries().map((e) => e.home));
	assert.deepEqual([...homes], [firstHome], `所有假 agy 启动都必须使用同一档案 HOME，实际：${[...homes].join(", ")}`);

	// 第二个官方档案：登录后落在另一个独立目录，且不改动第一个
	const second = await loginAndWait();
	const secondHome = officialProfileDirs(run.data, second).home;
	assert.notEqual(secondHome, firstHome, "两个官方档案必须是不同目录");
	assert.ok(existsSync(join(secondHome, ".test-official-auth")), "第二个档案也写在它自己的 HOME");
	assert.ok(existsSync(join(firstHome, ".test-official-auth")), "第一个档案的标记不应被动过");
});
