import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { PI_THINKING_LEVEL_ORDER, EXTENDED_THINKING_LEVELS, isThinkingLevel, isPiThinkingLevel, toPiThinkingLevel } from "@pi-assistant/shared";
import { applyModelSettings, createPiSession, disposeSession, promptSession } from "../src/pi-adapter/index.ts";
import { config } from "../src/config.ts";
import { initModels, models, cliChannelsReady, defaultThinkingSetting } from "../src/models.ts";
import { codexModelMeta, registerCodexModels, registerCodexProvider, type CodexChannel } from "../src/pi-adapter/cli-models/codex.ts";
import { mountModelRoutes } from "../src/routes/models.ts";
import { mountAgentRoutes } from "../src/routes/agents.ts";
import type { Env } from "../src/routes/common.ts";
import { disposeConversationRuntime, runtime } from "../src/runtime.ts";
import { createConversation } from "../src/conversations.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const app = new Hono<Env>();
const dataDir = config.dataDir;
const scenario = join(dataDir, "scenario"), log = join(dataDir, "wire.jsonl");
const full = { provider: "codex", id: "gpt-6.1-sol" }, small = "gpt-6-luna";
let channel: CodexChannel;
before(async () => {
	await initModels(memoryCredentialStore());
	await cliChannelsReady();
	writeFileSync(scenario, "models-extended");
	channel = await registerCodexProvider(models, {
		dataDir, command: () => join(import.meta.dirname, "fixtures/fake-codex.mjs"),
		extraEnv: () => ({ FAKE_CODEX_SCENARIO_FILE: scenario, FAKE_CODEX_LOG: log }),
	});
	mountModelRoutes(app);
	mountAgentRoutes(app);
});
after(() => channel?.disposeAll());

test("Pi 1.10 直连目录与 CLI 分离，扩展只按 CLI 实际声明追加，降档不伪造支持", () => {
	assert.ok(models.listModels("openai-codex").some(m => m.id === "gpt-6.3-astra"));
	for (const level of PI_THINKING_LEVEL_ORDER) assert.equal(toPiThinkingLevel(level), level);
	assert.equal(toPiThinkingLevel("bogus"), "off");
	const expected = ["off", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
	assert.deepEqual(models.supportedThinking("codex", full.id), expected);
	assert.deepEqual(models.listModels("codex").find(m => m.id === full.id)?.thinking, expected);
	const meta = codexModelMeta(models, full.id);
	assert.equal(meta?.defaultEffort, "medium");
	assert.equal(meta?.defaultServiceTier, "default");
	for (const level of EXTENDED_THINKING_LEVELS) {
		assert.ok(isThinkingLevel(level) && !isPiThinkingLevel(level));
		assert.equal(toPiThinkingLevel(level), "max");
		assert.equal(models.clampThinking("codex", full.id, level), level);
		assert.equal(models.clampThinking("codex", small, level), "high");
		assert.ok(!models.supportedThinking("openai-codex", "gpt-6.3-astra").includes(level));
		assert.ok(!Object.hasOwn(models.getModel("codex", full.id)!.thinkingLevelMap!, level));
	}
});

test("模型接口白名单升级提示、Fast 按目录声明；全局默认禁止持续工作且无副作用", async () => {
	const response = await app.request("/api/models?provider=codex");
	assert.equal(response.status, 200);
	const [a, b] = await response.json() as Array<{ fast: { capability: string }; upgrade: unknown }>;
	assert.deepEqual(a.fast, { capability: "unsupported", reason: "该模型未声明支持高速档" });
	assert.deepEqual(a.upgrade, { model: "gpt-6.3-astra", copy: "有新模型", retirementAt: 1900000000 });
	assert.equal(b.fast.capability, "requestable-unverified");
	assert.deepEqual(b.upgrade, { model: full.id });
	const before = defaultThinkingSetting();
	const res = await app.request("/api/models/default", { method: "PUT", body: JSON.stringify({ thinking: "persistent" }) });
	assert.equal(res.status, 400);
	assert.match(await res.text(), /不能设为全局默认档/);
	assert.equal(defaultThinkingSetting(), before);
});

test("助理显式选择两档，真实 Pi 正常会话和热切换只在 Codex turn/start 透传", async () => {
	const result = await app.request("/api/agents", { method: "POST", body: JSON.stringify({ name: "扩展档", model: full, thinking: "ultra" }) });
	assert.equal(result.status, 200);
	const { id } = await result.json() as { id: string };
	const conversation = createConversation(id);
	const rt = runtime(id, conversation.id);
	writeFileSync(scenario, "meta");
	try {
		for (const level of ["ultra", "persistent", "high"]) {
			if (level !== "ultra") {
				const patch = await app.request("/api/agents/" + id, { method: "PATCH", body: JSON.stringify({ thinking: level }) });
				assert.equal(patch.status, 200);
			}
			const res = await rt.turn("只返回本轮信息 " + level);
			assert.ok(res.ok, res.error ?? "应正常完成本轮");
			assert.equal((await rt.ensure())?.thinkingLevel, toPiThinkingLevel(level));
			const turns = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(r => r.method === "turn/start");
			assert.equal(turns.at(-1).params.effort, level);
		}
	} finally { await disposeConversationRuntime(conversation.id); }
});

test("帮手使用的独立会话：扩展切换和切到不支持的型号，实际帧随模型降档", async () => {
	writeFileSync(scenario, "meta");
	const session = await createPiSession({ models, model: full, thinking: "persistent", cwd: dataDir,
		agentDir: join(dataDir, "helper"), sessionDir: join(dataDir, "helper/sessions"),
		minimalExtensions: true, inMemorySession: true, extensions: [], systemPromptAppend: [], tools: ["read"] });
	try {
		for (const [id, level, expected] of [[full.id, "persistent", "persistent"], [full.id, "ultra", "ultra"], [small, "persistent", "high"]]) {
			if (expected !== "persistent") await applyModelSettings(session, models, { provider: "codex", id }, level);
			const before = readFileSync(log, "utf8").length;
			await promptSession(session, "输出请求档位");
			const turns = readFileSync(log, "utf8").slice(before).trim().split("\n").map(line => JSON.parse(line)).filter(r => r.method === "turn/start");
			assert.equal(turns.length, 1);
			assert.equal(turns[0].params.effort, expected);
		}
	} finally { await disposeSession(session); }
});

test("重新检测替换旧目录，未声明速度时保持旧版语义", async () => {
	writeFileSync(scenario, "models-no-tiers");
	await registerCodexModels(models, channel, true);
	assert.equal(codexModelMeta(models, full.id)?.upgrade, undefined);
	assert.equal(models.clampThinking("codex", full.id, "persistent"), "max");
	const rows = await (await app.request("/api/models?provider=codex")).json() as Array<{ fast: { capability: string } }>;
	assert.equal(rows[0].fast.capability, "requestable-unverified");
});
