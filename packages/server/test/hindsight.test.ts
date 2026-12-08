/**
 * Hindsight 后端（离线）：用一个假的 Hindsight HTTP 服务（远程模式，跳过安装）测
 * 同步队列、断线回退 basic、恢复后补写、遗忘/编辑、导出导入、向量模型变更后重建、自动挑选记忆模型、附属进程环境隔离。
 */
import { isTempDataDir } from "./setup.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
process.env.PIA_MOCK = "1";
const { db, setSetting } = await import("../src/db.ts");
const { memoryCredentialStore } = await import("./in-memory-credentials.ts");
const modelsMod = await import("../src/models.ts");
await modelsMod.initModels(memoryCredentialStore());
const { sidecar, sidecarEnv, paths, hindsightEnvHash, hindsightEnvInstalled } = await import("../src/memory/hindsight/sidecar.ts");
const { downloadInfo } = await import("../src/downloads.ts");
const { flush, mergeLedgerHits, stripRecallEcho, pendingCount, resyncAll, lastSyncError, isDocumentNotFound, isBankKnownEmpty, hindsightMemory } = await import("../src/memory/hindsight/provider.ts");
const settings = await import("../src/memory/hindsight/settings.ts");
const { memory } = await import("../src/memory/index.ts");
const { config } = await import("../src/config.ts");

// @ts-expect-error 测试夹具是 .mjs
const { fakeHindsight } = await import("../../../e2e/fixtures/fake-hindsight.mjs");

const agentId = "hs1";
db.prepare("INSERT OR IGNORE INTO agents(id, name, avatar, color, persona, created_at, memory_provider) VALUES(?,?,?,?,?,?,?)").run(agentId, "测试", "🧪", "#888", "", Date.now(), "hindsight");

test("Hindsight 后端：同步队列、回退、恢复补写、编辑/遗忘、导出导入、重建", async () => {
	const fake = fakeHindsight("rk");
	const port = await fake.start();
	// 先在 Hindsight 不可用时写入：进队列，检索回退到 basic
	settings.saveHindsightSettings({ mode: "remote", remoteUrl: `http://127.0.0.1:1`, remoteKey: "rk" });
	const a = await memory.remember(agentId, null, { content: "我住在杭州西湖边", kind: "fact", scope: "agent" });
	assert.ok(pendingCount() >= 1, "不可用时写入应排队");
	const fb = await memory.recall(agentId, null, "杭州西湖", 5);
	assert.ok(fb.some((x) => x.id === a.id && x.text === "我住在杭州西湖边"), "回退 basic 全文检索");
	// 恢复（指向假服务）→ 补写
	settings.saveHindsightSettings({ remoteUrl: `http://127.0.0.1:${port}` });
	await sidecar.restart();
	assert.equal(sidecar.status.state, "ready", sidecar.status.detail);
	await flush();
	assert.equal(pendingCount(), 0);
	assert.equal(fake.banks.get(`agent_${agentId}`)?.get(a.id), "我住在杭州西湖边");
	const hits = await memory.recall(agentId, null, "杭州", 5);
	assert.equal(hits[0].id, a.id);
	assert.equal(hits[0].text, "【抽取】我住在杭州西湖边", "检索结果来自 Hindsight，映射回账本 id");
	// 编辑 = 同一 documentId 重新写入
	await memory.update(agentId, a.id, { text: "我住在杭州滨江" });
	await flush();
	assert.equal(fake.banks.get(`agent_${agentId}`)?.get(a.id), "我住在杭州滨江");
	// 注入：账本事实 + 心智模型
	const ctx = await memory.context(agentId, null, "你好");
	assert.match(ctx, /杭州滨江/);
	assert.match(ctx, /用户偏好简洁/);
	// 遗忘
	assert.ok(await memory.forget(agentId, a.id));
	await flush();
	assert.ok(!fake.banks.get(`agent_${agentId}`)?.has(a.id));
	assert.ok(!(await memory.recall(agentId, null, "杭州", 5)).some((x) => x.id === a.id));
	// 导入（统一格式）→ 账本 + Hindsight 都有
	const n = await memory.importAgent(agentId, { format: "pi-assistant-memory/1", bank: "x", items: [{ id: "old", text: "我养了一只猫叫咪咪", createdAt: new Date().toISOString(), meta: { kind: "fact" } }] });
	assert.equal(n, 1);
	await flush();
	assert.ok([...fake.banks.get(`agent_${agentId}`)!.values()].includes("我养了一只猫叫咪咪"));
	const exp = await memory.exportAgent(agentId);
	assert.deepEqual(exp.agent.items.map((i) => i.text), ["我养了一只猫叫咪咪"]);
	// 换向量模型 → 删库重建，用账本原文重新写入
	const before = fake.calls.filter((c: string) => c === `DELETE /v1/default/banks/agent_${agentId}`).length;
	settings.saveHindsightSettings({ embedding: { kind: "local", model: "BAAI/bge-m3" } });
	await resyncAll();
	assert.equal(fake.calls.filter((c: string) => c === `DELETE /v1/default/banks/agent_${agentId}`).length, before + 1);
	assert.ok([...fake.banks.get(`agent_${agentId}`)!.values()].includes("我养了一只猫叫咪咪"));
	// 崩溃：健康检查连续失败 → down，读走 basic，写入排队；恢复后补写
	await fake.stop();
	await sidecar.tick();
	await sidecar.tick();
	assert.equal(sidecar.status.state, "down");
	await memory.remember(agentId, null, { content: "明天下午三点开会", kind: "note", scope: "agent" });
	assert.ok(pendingCount() >= 1);
	assert.ok((await memory.recall(agentId, null, "下午三点开会", 5)).length >= 1, "down 时检索走 basic");
	await sidecar.stop();
});

test("运行中掉线 → 先记进基础记忆、标记待同步、健康报问题；恢复后补写，什么都不丢；召回两个库并行；一轮结束自动写入；测试按钮三步", async () => {
	const { memoryHealth, resetHealth, setNotifier } = await import("../src/memory/hindsight/health.ts");
	const { memorySelfTest } = await import("../src/routes/memory.ts");
	resetHealth();
	const notes: string[] = [];
	setNotifier((n) => notes.push(n.title));
	const id3 = "hs3";
	db.prepare("INSERT OR IGNORE INTO agents(id, name, avatar, color, persona, created_at, memory_provider) VALUES(?,?,?,?,?,?,?)").run(id3, "测试3", "🧪", "#888", "", Date.now(), "hindsight");
	let fake = fakeHindsight("rk");
	const port = await fake.start();
	settings.saveHindsightSettings({ mode: "remote", remoteUrl: `http://127.0.0.1:${port}`, remoteKey: "rk" });
	try {
		await sidecar.restart();
		assert.equal(sidecar.status.state, "ready", sidecar.status.detail);
		await memory.remember(id3, null, { content: "我喜欢喝乌龙茶", kind: "fact", scope: "agent" });
		await flush();
		// 召回：用户库和助理库并行查（两个都发出去）
		fake.calls.length = 0;
		await memory.recall(id3, null, "乌龙茶", 5);
		assert.ok(fake.calls.filter((c: string) => c.endsWith("/memories/recall")).length >= 1);
		// 一轮结束自动写入（群聊头去掉，只记真实用户消息 + 最终回复）
		await memory.retainTurn(id3, "c1", { user: "（群聊「x」）\n【用户】周末去苏州\n——\n说明", assistant: "好的，苏州天气晴" });
		const turn = [...(fake.banks.get(`agent_${id3}`) ?? new Map())].find(([k]) => String(k).startsWith("turn:c1:"));
		assert.ok(turn, "一轮写进助理自己的库");
		assert.match(turn![1], /周末去苏州/);
		assert.doesNotMatch(turn![1], /群聊|说明/);
		assert.ok((fake.docTags.get(`agent_${id3}`)?.get(turn![0]) ?? []).length > 0, "带上分层标签");
		await memory.retainTurn(id3, "c1", { user: "密码：hunter2abc", assistant: "好的" });
		assert.equal([...(fake.banks.get(`agent_${id3}`) ?? new Map()).keys()].filter((k) => String(k).startsWith("turn:")).length, 1, "像密钥的不写");
		// 测试按钮：多轮工具调用 / JSON / 真实召回 三步，每步有耗时
		const steps = await memorySelfTest({ provider: "mock", id: "echo" });
		assert.deepEqual(steps.map((x) => x.name), ["多轮工具调用", "JSON 输出", "真实召回"]);
		assert.ok(steps.every((x) => x.ok && x.ms >= 0), JSON.stringify(steps));
		// 掉线：写入先进账本 + 队列，召回退回基础记忆，健康变 failing 并通知
		await fake.stop();
		const lost = await memory.remember(id3, null, { content: "我下个月搬去成都", kind: "fact", scope: "agent" });
		for (let i = 0; i < 3; i++) {
			const hits = await memory.recall(id3, null, "成都", 5);
			assert.ok(hits.some((x) => x.id === lost.id), "掉线时召回退回基础记忆，刚写的也能找到");
		}
		assert.ok(pendingCount() >= 1, "掉线时写入排队");
		assert.equal(memoryHealth().level, "failing", memoryHealth().summary);
		assert.ok(notes.includes("高级记忆出问题了"));
		// 恢复（同一端口、数据还在）→ 补写，队列清空，Hindsight 里有这条
		fake = fakeHindsight("rk", port);
		const banks0 = fake.banks;
		await fake.start();
		await sidecar.restart();
		assert.equal(sidecar.status.state, "ready", sidecar.status.detail);
		for (let i = 0; i < 60 && pendingCount() > 0; i++) await new Promise((r) => setTimeout(r, 50));
		await flush();
		assert.equal(pendingCount(), 0, "恢复后队列清空");
		assert.equal(banks0.get(`agent_${id3}`)?.get(lost.id), "我下个月搬去成都", "掉线期间写的补进 Hindsight");
		for (let i = 0; i < 3; i++) await memory.recall(id3, null, "成都", 5);
		assert.notEqual(memoryHealth().level, "failing");
		assert.ok(notes.includes("高级记忆已恢复"));
	} finally {
		setNotifier(() => {});
		resetHealth();
		await (await import("../src/llm-proxy.ts")).stopLlmProxy();
		await sidecar.stop();
		await fake.stop().catch(() => {});
	}
});

test("先用 basic 记、后切到 Hindsight（切换时它还没就绪）：就绪后自动补写旧记忆", async () => {
	const id2 = "hs2";
	db.prepare("INSERT OR IGNORE INTO agents(id, name, avatar, color, persona, created_at, memory_provider) VALUES(?,?,?,?,?,?,?)").run(id2, "测试2", "🧪", "#888", "", Date.now(), "basic");
	const old = await memory.remember(id2, null, { content: "我每天早上跑步", kind: "fact", scope: "agent" });
	db.prepare("UPDATE agents SET memory_provider = 'hindsight' WHERE id = ?").run(id2);
	assert.notEqual(sidecar.status.state, "ready");
	await memory.list(id2); // 打开记忆页：此时 Hindsight 未就绪
	const fake = fakeHindsight("rk");
	const port = await fake.start();
	settings.saveHindsightSettings({ mode: "remote", remoteUrl: `http://127.0.0.1:${port}`, remoteKey: "rk" });
	try {
		await sidecar.restart();
		assert.equal(sidecar.status.state, "ready", sidecar.status.detail);
		for (let i = 0; i < 40 && !fake.banks.get(`agent_${id2}`)?.has(old.id); i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(fake.banks.get(`agent_${id2}`)?.get(old.id), "我每天早上跑步");
	} finally {
		await sidecar.stop();
		await fake.stop();
	}
});

test("运行环境：当前包哈希、完成标记与 .venv 一致才已安装，下载登记复用同一判断", (t) => {
	assert.ok(isTempDataDir(config.dataDir));
	const project = paths().project;
	assert.equal(existsSync(project), false, "只创建本测试的临时环境");
	mkdirSync(project, { recursive: true });
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const marker = join(project, ".pia-installed");
	const venv = join(project, ".venv");
	const contents = ["pyproject.toml", ".python-version"].map((f) => readFileSync(join(import.meta.dirname, "..", "hindsight", f), "utf8"));
	const hash = createHash("sha256").update(contents.join("\0")).digest("hex").slice(0, 16);
	assert.equal(hindsightEnvHash(), hash, "沿用当前安装包两文件的原哈希算法");
	writeFileSync(join(project, "pyproject.toml"), "旧安装副本");
	writeFileSync(join(project, ".python-version"), "0.0");
	assert.equal(hindsightEnvHash(), hash, "不能根据数据目录里的旧副本算哈希");
	for (const c of [
		{ name: "缺少完成标记", marker: null, venv: true, installed: false },
		{ name: "旧包哈希", marker: "old-package-hash", venv: true, installed: false },
		{ name: "哈希后多了换行", marker: `${hash}\n`, venv: true, installed: false },
		{ name: "缺少虚拟环境", marker: hash, venv: false, installed: false },
		{ name: "全部匹配", marker: hash, venv: true, installed: true },
	]) {
		rmSync(marker, { force: true });
		rmSync(venv, { recursive: true, force: true });
		if (c.marker !== null) writeFileSync(marker, c.marker);
		if (c.venv) mkdirSync(venv);
		assert.equal(hindsightEnvInstalled(), c.installed, c.name);
		assert.equal(downloadInfo("hindsight-env")!.state, c.installed ? "ready" : "missing", `下载登记：${c.name}`);
	}
});

test("删除不存在文档的普通Error幂等消费，网络故障保留FIFO待重试", async () => {
 const id="hs-delete-race", bank=`agent_${id}`, fake=fakeHindsight("rk");
 db.prepare("INSERT INTO agents(id,name,avatar,color,created_at,memory_provider) VALUES(?,?,?,?,?,?)").run(id,"fixture","x","x",0,"hindsight");
 const port=await fake.start();
 settings.saveHindsightSettings({mode:"remote",remoteUrl:`http://127.0.0.1:${port}`,remoteKey:"rk"});
 try {
  await sidecar.stop();
  const a=await memory.remember(id,null,{content:"待删除的离线记忆",scope:"agent"});
  await memory.forget(id,a.id);
  const b=await memory.remember(id,null,{content:"后续必须成功同步的记忆",scope:"agent"});
  await sidecar.restart(); await flush();
  assert.ok(fake.calls.includes(`DELETE /v1/default/banks/${bank}/documents/${a.id}`));
  assert.equal(pendingCount(),0); assert.equal(lastSyncError(),null);
  assert.equal(fake.banks.get(bank)?.get(b.id),"后续必须成功同步的记忆");
  const { HindsightClient }=await import("@vectorize-io/hindsight-client");
  const client=new HindsightClient({baseUrl:`http://127.0.0.1:${port}`,apiKey:"rk"});
  await assert.rejects(client.deleteDocument(bank,a.id),(e: unknown)=>{
   assert.ok(e instanceof Error); assert.match(e.message,/deleteDocument failed:.*Document not found/);
   assert.equal((e as Error & {statusCode?:number}).statusCode,undefined);
   return true;
  });
  // ready 保持不变而 HTTP 服务断线：真实 SDK 网络异常不能丢弃删除或后续任务。
  await fake.stop();
  await memory.forget(id,b.id); await flush();
  const later=await memory.remember(id,null,{content:"队头失败时不可越过的记忆",scope:"agent"}); await flush();
  assert.ok(pendingCount()>=2); assert.ok(lastSyncError());
  assert.ok(db.prepare("SELECT 1 FROM memory_sync WHERE item_id=? AND op='delete' AND last_error IS NOT NULL").get(b.id));
  assert.ok(db.prepare("SELECT 1 FROM memory_sync WHERE item_id=? AND op='retain'").get(later.id));
 } finally {
  await sidecar.stop(); await fake.stop();
  db.prepare("DELETE FROM memory_sync WHERE bank=?").run(bank);
 }
});
test("文档不存在判定兼容SDK错误，不吞其他失败", () => {
 for(const e of [{statusCode:404},{status:404},{response:{status:404}},new Error('deleteDocument failed: {"detail":"Document not found"}'),"DOCUMENT NOT FOUND"]) assert.equal(isDocumentNotFound(e),true);
 for(const e of [null,undefined,{status:500},{statusCode:401},{response:{status:403}},new Error("Bank not found"),new Error("fetch failed"),new Error("Internal server error")]) assert.equal(isDocumentNotFound(e),false);
});
test("自动挑选记忆用模型：同渠道里便宜快速的优先", () => {
	const ms = [
		{ provider: "openai", id: "gpt-5" },
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "deepseek", id: "deepseek-v4-flash" },
	];
	assert.deepEqual(settings.pickMemoryModel(ms, { provider: "openai", id: "gpt-5" }), { provider: "openai", id: "gpt-5-mini" });
	assert.deepEqual(settings.pickMemoryModel(ms, { provider: "anthropic", id: "x" }), { provider: "openai", id: "gpt-5-mini" });
	assert.deepEqual(settings.pickMemoryModel([{ provider: "a", id: "big" }], { provider: "a", id: "big" }), { provider: "a", id: "big" });
	assert.equal(settings.pickMemoryModel([], null), null);
});

test("附属进程环境：HOME/缓存/模型都在我们的数据目录；外部 Python/uv/Hindsight 变量被清掉；密钥不进环境", () => {
	process.env.PYTHONPATH = "/evil";
	process.env.UV_INDEX_URL = "https://evil.example/simple";
	process.env.HINDSIGHT_API_LLM_API_KEY = "user-own-key";
	process.env.VIRTUAL_ENV = "/home/u/.venv";
	const env = sidecarEnv({ s: settings.DEFAULTS, sec: { tenantKey: "tk" }, mirror: "china", proxyUrl: "http://127.0.0.1:9/v1", proxyToken: "pt", uvDir: "/x/bin" });
	for (const k of ["HOME", "USERPROFILE", "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "HF_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) assert.ok(env[k]!.startsWith(config.dataDir), `${k}=${env[k]}`);
	assert.equal(env.PYTHONPATH, "");
	assert.equal(env.VIRTUAL_ENV, "");
	assert.equal(env.UV_INDEX_URL, "");
	assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "pt", "模型密钥只是网关的一次性令牌");
	assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, "http://127.0.0.1:9/v1");
	assert.equal(env.UV_DEFAULT_INDEX, "https://pypi.tuna.tsinghua.edu.cn/simple");
	assert.equal(env.HF_ENDPOINT, "https://hf-mirror.com");
	assert.ok(env.PATH!.startsWith("/x/bin"));
	assert.equal(env.HINDSIGHT_API_TENANT_API_KEY, "tk");
	assert.equal(env.HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID, "intfloat/multilingual-e5-small");
	assert.equal(env.HINDSIGHT_API_RERANKER_PROVIDER, "flashrank");
	assert.equal(env.HINDSIGHT_API_RERANKER_MAX_CANDIDATES, "30", "本地重排序默认收紧到 30 条（官方配置项），CPU 上召回不再动辄几十秒");
	assert.equal(env.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW, "15", "自动注入的低预算召回只重排 15 条");
	assert.equal(env.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_MID, "30", "工具主动召回重排 30 条");
	assert.equal(env.HINDSIGHT_API_REFLECT_MAX_ITERATIONS, "5", "反思轮次上限收紧到 5，避免空转撞 120s 超时");
	assert.ok(env.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR!.startsWith(paths().root));
	for (const k of ["PYTHONPATH", "UV_INDEX_URL", "HINDSIGHT_API_LLM_API_KEY", "VIRTUAL_ENV"]) delete process.env[k];
	assert.throws(() => settings.saveHindsightSettings({ embedding: { kind: "openai", baseUrl: "", model: "" } }), /向量接口/);
	setSetting("hindsight", {});
});

test("召回：Hindsight 凑满条数时，账本里字面命中的原话也要留位置（刚写入还没抽取完、语义没排上来的不丢）", () => {
	const it = (id: string, score: number) => ({ id, bank: "user", text: id, kind: "fact", scope: "user", status: "verified", createdAt: "", score }) as never;
	const hs = Array.from({ length: 8 }, (_, i) => it(`hs${i}`, 1 / (1 + i)));
	const out = mergeLedgerHits(hs, [it("mem_car", 0.01), it("hs0", 0.01)], 8, 3, new Set(["mem_car"])) as { id: string }[];
	assert.equal(out.length, 8);
	assert.equal(out[0].id, "hs0");
	assert.equal(out[1].id, "mem_car", "待同步条目按最高相关分保鲜");
	assert.equal(out.filter((x) => x.id === "hs0").length, 1, "已在 Hindsight 结果里的不重复");
	assert.deepEqual((mergeLedgerHits(hs.slice(0, 2), [], 8) as { id: string }[]).map((x) => x.id), ["hs0", "hs1"]);
	const many = mergeLedgerHits(hs, ["a", "b", "c", "d"].map((x) => it(x, 0.01)), 8) as { id: string }[];
	assert.equal(many.filter((x) => /^[abcd]$/.test(x.id)).length, 3, "最多占 3 个位置");
});

test("回合写入：原样列出的召回结果不再写回记忆，正常的话保留", () => {
	const t = "我在记忆里找到了这些：\n\n- [hs_51d4-6408] (agent/experience, 2026-10-26) - [hs_06d4] (agent/experience, 2026-10-26) 助理：好的\n- [mem_mvou57] (user/fact, 2026-10-26) 我的猫叫豆豆\n\n你的猫叫豆豆。";
	assert.equal(stripRecallEcho(t), "我在记忆里找到了这些：\n\n你的猫叫豆豆。");
	assert.equal(stripRecallEcho("普通回答，提到 [链接](x) (备注)"), "普通回答，提到 [链接](x) (备注)");
});


test("召回：真实分数跨库排序与官方检索参数", async () => {
 const fake = fakeHindsight("rk"), port = await fake.start();
 const requests: Record<string, unknown>[] = [];
 const reflectRequests: Record<string, unknown>[] = [];
 let legacyMode = false;
 const proxy = createServer(async (req,res) => {
  const chunks: Buffer[]=[]; for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body=Buffer.concat(chunks);
  if (req.url?.endsWith("/reflect")) { reflectRequests.push(JSON.parse(body.toString())); }
 if (req.url?.endsWith("/memories/recall")) {
   requests.push(JSON.parse(body.toString()));
   const high=req.url.includes("/banks/user/");
   res.setHeader("Content-Type","application/json");
   res.end(JSON.stringify({results:legacyMode ? [{id:"legacy",text:"旧服务兼容",type:"world"}] : [
    {id:high?"high":"low",text:high?"强相关":"弱相关",scores:{final:high?0.9:0.12},type:"observation"},
    {id:"zero",text:"零相关",scores:{final:0},type:"world"},
    {id:"negative",text:"负相关",scores:{final:-0.1},type:"world"}]})); return;
  }
  const response=await fetch(`http://127.0.0.1:${port}${req.url}`,{method:req.method,headers:{"Authorization":"Bearer rk","Content-Type":"application/json"},...(body.length?{body}: {})});
  res.writeHead(response.status,{"Content-Type":"application/json"}); res.end(await response.text());
 });
 await new Promise<void>(resolve=>proxy.listen(0,"127.0.0.1",resolve));
 settings.saveHindsightSettings({ mode:"remote", remoteUrl:`http://127.0.0.1:${(proxy.address() as import("node:net").AddressInfo).port}`, remoteKey:"rk" });
 try {
  await sidecar.restart();
  assert.equal(sidecar.ready,true,sidecar.status.detail);
  // user 库平时只由主会话写入：这里先放一条，验证「跨库按真实分数排序」不会被空库快速跳过。
  for (const [id, bank, text] of [["seed_user_profile", "user", "用户的偏好和习惯"], ["seed_agent_fact", `agent_${agentId}`, "项目里的一个事实"]])
   db.prepare("INSERT OR REPLACE INTO memory_items(id, bank, text, created_at) VALUES(?, ?, ?, ?)")
    .run(id, bank, text, new Date().toISOString());
  const hits = await memory.recall(agentId,null,"唯一检索样本",8);
  assert.ok(requests.length >= 2);
  for (const body of requests) { assert.equal(body.prefer_observations,true); assert.deepEqual(body.min_scores,{semantic:0.35}); assert.equal(body.budget,"mid","主动召回默认 mid"); }
  await memory.recall(agentId,null,"唯一检索样本",8,{budget:"low"});
  assert.equal(requests[requests.length-1]!.budget,"low","调用方可透传低预算召回");
  await hindsightMemory.reflect!(`agent_${agentId}`,"今天聊了什么",{tags:["kind:fact"]});
  await hindsightMemory.reflect!(`agent_${agentId}`,"今天聊了什么",{tags:["kind:fact"]});
  assert.equal(reflectRequests[reflectRequests.length-1]!.budget,"low","反思默认走低预算，避免多轮空转超时");
  assert.equal(hits[0].score,0.9);
  assert.equal(hits.find(i=>i.id==="hs_low")?.score,0.12);
  assert.ok(!hits.some(i=>/zero|negative/.test(i.id)));
  legacyMode = true;
  const legacy = await memory.recall(agentId,null,"唯一检索样本",8);
  assert.equal(legacy[0].score,1);
 } finally { await sidecar.stop(); await new Promise<void>(resolve=>proxy.close(()=>resolve())); await fake.stop(); }
});
test("普通账本低权重补位，待同步条目保鲜但不覆盖高分语义", () => {
 const item=(id:string,score:number)=>({id,text:id,createdAt:"",score});
 const hs=[item("semantic",0.8)];
 assert.equal(mergeLedgerHits(hs,[item("ledger",1)],8)[1].score,0.4);
 assert.equal(mergeLedgerHits(hs,[item("pending",1)],8,3,new Set(["pending"]))[1].score,0.8*0.9);
 assert.equal(mergeLedgerHits([], [item("pending",1)],8,3,new Set(["pending"]))[0].score,0.6);
 assert.equal(mergeLedgerHits([], [item("ledger",1)],8)[0].score,0.35);
 assert.deepEqual(mergeLedgerHits(hs,[item("ledger",1)],1).map(i=>i.id),["semantic"]);
});

test("召回：账本原文和 Hindsight 抽出的同一句话只留一条", () => {
	const it = (id: string, text: string, score: number) => ({ id, bank: "user", text, kind: "fact", scope: "user", status: "verified", createdAt: "", score }) as never;
	const out = mergeLedgerHits([it("mem_a", "车牌号是浙A·7Q2K9。 | Involving: 邓小明", 1), it("hs_b", "车牌号是浙A·7Q2K9。", 0.5), it("hs_c", "喝美式", 0.33)], [], 8) as { id: string }[];
	assert.deepEqual(out.map((x) => x.id), ["mem_a", "hs_c"]);
});

test("空库：从没写入过的库直接跳过远程召回与反思（零等待、不发请求）", async () => {
	const fake = fakeHindsight("rk");
	const port = await fake.start();
	try {
		settings.saveHindsightSettings({ mode: "remote", remoteUrl: `http://127.0.0.1:${port}`, remoteKey: "rk" });
		await sidecar.restart();
		assert.equal(sidecar.ready, true, sidecar.status.detail);
		// 空库跳过只在本机自管（local）模式成立：远程模式可能别处已写入，必须实检。
		const remote = { mode: "remote" as const, remoteUrl: `http://127.0.0.1:${port}`, remoteKey: "rk" };
		settings.saveHindsightSettings({ mode: "local" });
		const recalls = () => fake.calls.filter((c: string) => c.endsWith("/memories/recall")).length;
		const reflects = () => fake.calls.filter((c: string) => c.endsWith("/memories/reflect")).length;
		const before = recalls();
		assert.deepEqual(await hindsightMemory.recall("agent_never_written", "随便问问", {}), []);
		assert.equal(recalls(), before, "空库不触发远程召回");
		const reflectBefore = reflects();
		assert.deepEqual(await hindsightMemory.reflect!("agent_never_written", "随便问问", { tags: ["kind:fact"] }), { answer: "", citations: [] });
		assert.equal(reflects(), reflectBefore, "空库不触发远程反思");
		settings.saveHindsightSettings(remote);
	} finally {
		await sidecar.stop();
		await fake.stop();
	}
});

test("远程模式不做空库跳过；分级重排上限只注入本地重排", () => {
	settings.saveHindsightSettings({ mode: "remote", remoteUrl: "http://127.0.0.1:1", remoteKey: "rk" });
	assert.equal(isBankKnownEmpty("agent_remote_unknown"), false, "远程模式不能凭本机账本判空库");
	assert.equal(isBankKnownEmpty("user"), false, "远程模式的 user 库同样不跳过");
	const base = { sec: { tenantKey: "tk" }, mirror: "china" as const, proxyUrl: "http://127.0.0.1:9/v1", proxyToken: "pt", uvDir: "/x/bin" };
	const local = sidecarEnv({ ...base, s: { ...settings.DEFAULTS, reranker: { kind: "local", model: "ms-marco-MultiBERT-L-12" } } });
	assert.equal(local.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW, "15");
	assert.equal(local.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_MID, "30");
	assert.equal(local.HINDSIGHT_API_REFLECT_MAX_ITERATIONS, "5");
	const remoteRr = sidecarEnv({ ...base, sec: { tenantKey: "tk", rerankerKey: "rk" }, s: { ...settings.DEFAULTS, reranker: { kind: "siliconflow", model: "BAAI/bge-reranker-v2-m3", baseUrl: "https://api.siliconflow.cn/v1" } } });
	assert.equal(remoteRr.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW, undefined, "云端重排不受本地候选上限约束");
	assert.equal(remoteRr.HINDSIGHT_API_RERANKER_MAX_CANDIDATES_MID, undefined);
	assert.equal(remoteRr.HINDSIGHT_API_REFLECT_MAX_ITERATIONS, "5", "反思轮次上限对两种重排都生效");
});
