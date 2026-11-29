/** Real Pi session and four protocol adapters; only repository fake executables. */
import "./setup.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { listAgyModels, listOpencodeModels } from "../src/cli-agents/detect.ts";
import { registerAntigravityProvider } from "../src/pi-adapter/cli-models/antigravity.ts";
import { registerClaudeCodeProvider } from "../src/pi-adapter/cli-models/claude-code.ts";
import { registerCodexProvider } from "../src/pi-adapter/cli-models/codex.ts";
import { registerOpencodeProvider } from "../src/pi-adapter/cli-models/opencode.ts";
import { boundedCompaction, compactSession } from "../src/pi-adapter/compaction-fallback.ts";
import { applyModelSettings, createPiSession, defineTool, disposeSession, lastAssistantText, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
import type { Env } from "../src/routes/common.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("四个编程工具来回切换：各用当前模型整理、传递摘要和新请求、执行工具且不重复旧步骤", { timeout: 60_000 }, async t => {
	const dataDir = mkdtempSync(join(tmpdir(), "pia-switch-session-"));
	const scenarioFile = join(dataDir, "scenario");
	let scenario = "meta";
	const selectScenario = (value: string) => { scenario = value; writeFileSync(scenarioFile, value); };
	selectScenario("meta");
	const fake = (name: string) => join(import.meta.dirname, "fixtures", `fake-${name}.mjs`);
	const app = new Hono<Env>(); mountToolBridgeRoutes(app);
	const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
	await new Promise<void>(r => server.once("listening", r));
	const bridgeBaseUrl = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	const channels: { disposeAll(): void }[] = [];
	t.after(() => { for (const channel of channels) channel.disposeAll(); (server as import("node:http").Server).closeAllConnections(); server.close(); rmSync(dataDir, { recursive: true, force: true }); });
	channels.push(await registerAntigravityProvider(models, { dataDir, bridgeBaseUrl, command: () => fake("agy"), extraEnv: () => ({ FAKE_AGY_SCENARIO_FILE: scenarioFile }), families: await listAgyModels(fake("agy")), collectMs: 50 }));
	channels.push(await registerCodexProvider(models, { dataDir, command: () => fake("codex"), extraEnv: () => ({ FAKE_CODEX_SCENARIO_FILE: scenarioFile }) }));
	channels.push(await registerClaudeCodeProvider(models, { dataDir, bridgeBaseUrl, command: () => fake("claude"), extraEnv: () => ({ FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_MODELS: "none" }) }));
	channels.push(await registerOpencodeProvider(models, { dataDir, bridgeBaseUrl, command: () => fake("opencode"), extraEnv: () => ({ FAKE_OPENCODE_SCENARIO_FILE: scenarioFile }), models: await listOpencodeModels(fake("opencode"), { dataDir }), collectMs: 50 }));
	const targets = [
		{ provider: "antigravity", id: "claude-sonnet-5-5", label: "反重力" },
		{ provider: "codex", id: "gpt-6.1-sol", label: "Codex" },
		{ provider: "claude-code", id: "sonnet", label: "Claude" },
		{ provider: "opencode-cli", id: "opencode-go/deepseek-v4.1-flash", label: "OpenCode" },
	];
	const ran: string[] = [];
	const echo = defineTool({ name: "echo", label: "回显", description: "合成测试回显", parameters: Type.Object({ text: Type.String() }), execute: async (_id, args) => {
		ran.push(args.text); return { content: [{ type: "text" as const, text: `ECHO:${args.text}` }], details: {} };
	} });
	const session = await createPiSession({ models, cwd: dataDir, agentDir: join(dataDir, "agent"), sessionDir: join(dataDir, "sessions"),
		model: targets[0], systemPromptAppend: ["合成切换验收"], tools: ["echo"], customTools: [echo] as never, minimalExtensions: true,
		extensions: [{ name: "current-model-summary", factory: boundedCompaction({ confirm: async () => true }) }],
	});
	t.after(() => disposeSession(session));
	const id = session.sessionId;
	let lastSummary = "停止部署";
	for (const [i, target] of [...targets, ...targets].entries()) {
		await applyModelSettings(session, models, target, "high");
		selectScenario("meta");
		await promptSession(session, `交接标记${i}：停止部署，继续验收`);
		const received = JSON.parse(lastAssistantText(session)) as { input?: string; first?: string };
		const input = received.input ?? received.first ?? "";
		assert.match(input, new RegExp(`交接标记${i}`));
		assert.ok(input.includes(lastSummary), `${target.provider} 必须收到期间摘要`);
		selectScenario("one-tool");
		await promptSession(session, `执行第${i}个新回显`);
		assert.equal(lastAssistantText(session), "got:ECHO:hi", target.provider);
		assert.equal(ran.length, i + 1, "每次只执行新工具，不重做旧调用");
		selectScenario("summary");
		// Short synthetic turns still exercise the public compaction preparation/hook.
		session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const result = await compactSession(session).catch(error => { throw new Error(`${i} ${target.provider} (${JSON.stringify(session.settingsManager.getCompactionSettings(session.model))}): ${error}`); });
		assert.ok(result.summary.includes(target.label) && result.summary.includes("摘要"), `${target.provider}: ${result.summary}`);
		lastSummary = result.summary;
		assert.equal(session.sessionId, id);
	}
	assert.equal(session.sessionManager.getBranch().filter(e => e.type === "compaction").length, 8);
});
