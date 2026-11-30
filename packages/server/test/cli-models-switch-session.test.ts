/** Real Pi session and four protocol adapters; only repository fake executables. */
import "./setup.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { AGY_IMAGE_HINT, blocksToPlainText, renderFreshInput } from "../src/pi-adapter/cli-models/convert.ts";
import type { CliChannel } from "../src/pi-adapter/cli-models/channel-core.ts";
import { splitTurnMemory, withTurnMemory } from "../src/pi-adapter/cli-models/context-input.ts";
import { listAgyModels, listOpencodeModels } from "../src/cli-agents/detect.ts";
import { registerAntigravityProvider } from "../src/pi-adapter/cli-models/antigravity.ts";
import { registerClaudeCodeProvider } from "../src/pi-adapter/cli-models/claude-code.ts";
import { registerCodexProvider } from "../src/pi-adapter/cli-models/codex.ts";
import { registerOpencodeProvider } from "../src/pi-adapter/cli-models/opencode.ts";
import { boundedCompaction, compactSession, type CompactionProgress } from "../src/pi-adapter/compaction-fallback.ts";
import { applyModelSettings, createPiSession, defineTool, disposeSession, lastAssistantText, PiModels, promptSession, Type } from "../src/pi-adapter/index.ts";
import type { Env } from "../src/routes/common.ts";
import { mountToolBridgeRoutes } from "../src/routes/tool-bridge.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

test("四个编程工具来回切换：各自分段停止续跑、传递摘要和新请求、工具不重复执行", { timeout: 60_000 }, async t => {
	const dataDir = mkdtempSync(join(tmpdir(), "pia-switch-session-"));
	const scenarioFile = join(dataDir, "scenario");
	const traceFile = join(dataDir, "agy.jsonl");
	const trace = () => readFileSync(traceFile,"utf8").trim().split("\n").map(line => JSON.parse(line) as {event:string; text?:string; pid:number; seq?:number});
	let scenario = "meta";
	const selectScenario = (value: string) => { scenario = value; writeFileSync(scenarioFile, value); };
	selectScenario("meta");
	const fake = (name: string) => join(import.meta.dirname, "fixtures", `fake-${name}.mjs`);
	const app = new Hono<Env>(); mountToolBridgeRoutes(app);
	const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
	await new Promise<void>(r => server.once("listening", r));
	const bridgeBaseUrl = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
	const channels: CliChannel[] = [];
	const commands = new Map<string, number>();
	const command = (name: string) => () => { commands.set(name, (commands.get(name) ?? 0) + 1); return fake(name); };
	t.after(() => { for (const channel of channels) channel.disposeAll(); (server as import("node:http").Server).closeAllConnections(); server.close(); rmSync(dataDir, { recursive: true, force: true }); });
	channels.push(await registerAntigravityProvider(models, { dataDir, bridgeBaseUrl, command: command("agy"), extraEnv: () => ({ FAKE_AGY_SCENARIO_FILE: scenarioFile, FAKE_AGY_TRACE: traceFile }), families: await listAgyModels(fake("agy")), collectMs: 50 }));
	channels.push(await registerCodexProvider(models, { dataDir, command: command("codex"), extraEnv: () => ({ FAKE_CODEX_SCENARIO_FILE: scenarioFile }) }));
	channels.push(await registerClaudeCodeProvider(models, { dataDir, bridgeBaseUrl, command: command("claude"), extraEnv: () => ({ FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_MODELS: "none" }) }));
	channels.push(await registerOpencodeProvider(models, { dataDir, bridgeBaseUrl, command: command("opencode"), extraEnv: () => ({ FAKE_OPENCODE_SCENARIO_FILE: scenarioFile }), models: await listOpencodeModels(fake("opencode"), { dataDir }), collectMs: 50 }));
	const targets = [
		{ provider: "antigravity", id: "claude-sonnet-5-5", label: "反重力" },
		{ provider: "codex", id: "gpt-6.1-sol", label: "Codex" },
		{ provider: "claude-code", id: "sonnet", label: "Claude" },
		{ provider: "opencode-cli", id: "opencode-go/deepseek-v4.1-flash", label: "OpenCode" },
	];
	const ran: string[] = [];
	let modelSelection = new AbortController();
	let abortInTool = false;
	const echo = defineTool({ name: "echo", label: "回显", description: "合成测试回显", parameters: Type.Object({ text: Type.String() }), execute: async (_id, args) => {
		ran.push(args.text);
		if (abortInTool) modelSelection.abort(new Error("模型已切换"));
		return { content: [{ type: "text" as const, text: `ECHO:${args.text}` }], details: {} };
	} });
	let stopAfterFirst = false;
	const progress: CompactionProgress[] = [];
	const session = await createPiSession({ models, cwd: dataDir, agentDir: join(dataDir, "agent"), sessionDir: join(dataDir, "sessions"),
		model: targets[0], modelSelectionSignal: () => modelSelection.signal, systemPromptAppend: ["合成切换验收"], tools: ["echo"], customTools: [echo] as never, minimalExtensions: true,
		extensions: [{ name: "current-model-summary", factory: boundedCompaction({ confirm: async () => true, progress: p => {
			progress.push(p);
			if (stopAfterFirst && p.status === "running" && p.completed === 1) session.abortCompaction();
		} }) }],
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
		if (i < targets.length) {
			// Public session entries seed large *offline* history without spending model calls.
			session.sessionManager.appendMessage({ role: "user", content: "完整代码记录\n" + "x".repeat(Math.ceil((session.model!.contextWindow - session.model!.maxTokens) * 2.5)), timestamp: Date.now() });
			session.sessionManager.appendMessage({ role: "user", content: "最新待办：继续验收", timestamp: Date.now() });
			session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			stopAfterFirst = true;
			await assert.rejects(compactSession(session), /取消/, target.provider);
			assert.equal(progress.at(-1)?.completed, 1);
			assert.ok(progress.at(-1)!.total > 1, `${target.provider} 必须覆盖跨段续跑`);
			assert.equal(session.sessionManager.getBranch().filter(e => e.type === "compaction").length, i);
			stopAfterFirst = false;
		}
		// Short synthetic turns still exercise the public compaction preparation/hook.
		session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const result = await compactSession(session).catch(error => { throw new Error(`${i} ${target.provider} (${JSON.stringify(session.settingsManager.getCompactionSettings(session.model))}): ${error}`); });
		assert.ok(result.summary.includes(target.label) && result.summary.includes("摘要"), `${target.provider}: ${result.summary}`);
		assert.equal(progress.at(-1)?.resumed, i < targets.length ? 1 : 0, target.provider);
		lastSummary = result.summary;
		assert.equal(session.sessionId, id);
	}
	assert.equal(session.sessionManager.getBranch().filter(e => e.type === "compaction").length, 8);
	abortInTool = true;
	for (const target of targets) {
		modelSelection = new AbortController();
		await applyModelSettings(session, models, target, "high");
		selectScenario("one-tool");
		const callsBefore = ran.length;
		await promptSession(session, `切换时丢弃旧工具结果：${target.label}`);
		assert.equal(ran.length, callsBefore + 1);
		assert.equal(modelSelection.signal.aborted, true);
		assert.doesNotMatch(lastAssistantText(session), /got:ECHO/);
		assert.ok(session.messages.some(m => m.role === "assistant" && m.stopReason === "aborted" && /切换/.test(m.errorMessage ?? "")), target.label);
	}
	abortInTool = false;
	modelSelection = new AbortController();
	for (const [i, target] of targets.entries()) await t.test(`${target.label}：摘要超限零发送、续用失败完整重开、等待流时切换中止`, { timeout: 12000 }, async () => {
		const name = ["agy", "codex", "claude", "opencode"][i];
		const channel = channels[i], model = models.runtime.getModels(target.provider).find(m=>m.id===target.id)!;
		const sessionId = `matrix-${name}`;
		const summary = convertToLlm([{role:"compactionSummary",summary:"交接单；禁止部署。",tokensBefore:1000,timestamp:1}])[0];
		const user = (content: string): Message => ({role:"user",content,timestamp:2});
		const stem = [summary,user("保留的近期尾部")];
		const tools = [{name:"echo",description:"合成回显",parameters:Type.Object({text:Type.String()})}];
		const stream = (messages: Message[], extra: SimpleStreamOptions = {}, oneShot = false) => channel.streamSimple(model, normalizeContext({messages,tools:oneShot ? [] : tools}), {sessionId,...extra});
		const text = (m: AssistantMessage) => m.content.flatMap(b=>b.type==="text" ? [b.text] : []).join("");
		selectScenario("meta");
		const n = commands.get(name), traces = trace().length;
		for (const oneShot of [false,true]) {
			const blocked = await stream([...stem,user("x".repeat(model.contextWindow*8))],{},oneShot).result();
			assert.match(blocked.errorMessage ?? "", /尚未发送/);
			assert.equal(commands.get(name),n);
			assert.equal(trace().length,traces);
		}
		const first = await stream(stem).result();
		assert.equal(first.stopReason,"stop",first.errorMessage ?? "");
		const saved = channel.store.get(sessionId)!;
		assert.ok(saved.summaryHash);
		// Codex keeps one shared hub; an unknown thread exercises its actual thread/resume RPC.
		if (name === "codex") channel.store.set(sessionId,{...saved,claudeSessionId:"fixture-missing-thread"});
		else channel.disposeAll();
		selectScenario(name === "claude" ? "stage1-resume-missing" : name === "codex" ? "meta" : "resume-missing");
		const retried = await stream([...stem,first,user("本轮增量")]).result();
		assert.equal(retried.stopReason,"stop",retried.errorMessage ?? "");
		const actual = text(retried);
		assert.match(actual,/交接单；禁止部署。[^]*保留的近期尾部[^]*本轮增量/);
		assert.doesNotMatch(actual,/条对话已省略/);
		assert.notEqual(channel.store.get(sessionId)!.claudeSessionId,saved.claudeSessionId);
		selectScenario(name === "claude" ? "stall" : name === "opencode" ? "hang-text" : "stage1-stall");
		const selection = new AbortController();
		const running = stream([user("等待中的旧模型")],{piaModelSelection:selection.signal} as SimpleStreamOptions);
		const deadline = setTimeout(()=>selection.abort(),7000);
		let sawOutput = false;
		try {
			for await (const event of running) if (event.type === "text_delta" && !sawOutput) { sawOutput = true; selection.abort(); }
			const stopped = await running.result();
			assert.ok(sawOutput,"must stop an in-flight fake process, not a pre-aborted request");
			assert.equal(stopped.stopReason,"aborted");
			assert.match(stopped.errorMessage ?? "", /模型已切换/);
			assert.equal(channel.liveCount(),0);
		} finally { clearTimeout(deadline); if (name !== "codex") channel.disposeAll(); }
	});
	await t.test("Codex 整理 → AGY 整理 → 重开 → 假 AGY 首包逐字对照", async () => {
		const manager = SessionManager.create(dataDir, join(dataDir, "reopen"));
		manager.appendMessage({role:"user",timestamp:1,content:"目标：停止部署，继续验收。"});
		manager.appendMessage({role:"user",timestamp:2,content:"第一次切换"});
		let sdkCut: string | undefined;
		const open = (model: typeof targets[number]) => createPiSession({ models, cwd:dataDir, agentDir:join(dataDir,"agent"), sessionDir:join(dataDir,"reopen"), sessionFile:manager.getSessionFile(),
			model, systemPromptAppend:[], tools:["echo"], customTools:[echo] as never, minimalExtensions:true,
			extensions:[{name:"observe-cut",factory:pi=>{pi.on("session_before_compact", event=>{ sdkCut=event.preparation.firstKeptEntryId; });}},
				{name:"bounded-compaction",factory:boundedCompaction({confirm:async()=>true})}], });
		let reopened = await open(targets[1]);
		try {
			selectScenario("summary");
			reopened.settingsManager.applyOverrides({compaction:{keepRecentTokens:1}});
			assert.match((await compactSession(reopened)).summary,/Codex/);
			const old = reopened.sessionManager.appendMessage({role:"user",timestamp:3,content:"必须移进摘要:" + "p".repeat(62_000)});
			const images = Array.from({length:6},()=>({type:"image" as const,mimeType:"image/png",data:"AA=="}));
			const kept = reopened.sessionManager.appendMessage({role:"user",timestamp:4,content:[{type:"text",text:"保留尾部:" + "x".repeat(40_000)},...images]});
			await applyModelSettings(reopened,models,targets[0],"high");
			const originalProjection = reopened.sessionManager.buildSessionProjection().entries;
			const latest = originalProjection.find(e=>e.sourceEntry.id===kept)!;
			reopened.settingsManager.applyOverrides({compaction:{keepRecentTokens:latest.messages.reduce((n,m)=>n+estimateTokens(m),1)}});
			const result = await compactSession(reopened);
			const cutIndex = originalProjection.findIndex(e=>e.sourceEntry.id===sdkCut);
			const moveIndex = originalProjection.findIndex(e=>e.sourceEntry.id===old);
			assert.ok(cutIndex >= 0 && cutIndex <= moveIndex, "SDK may include metadata immediately preceding the old user turn");
			const originalTail = originalProjection.slice(cutIndex).flatMap(e=>e.messages);
			const saved = reopened.sessionManager.getBranch().findLast(e=>e.type==="compaction");
			assert.ok(saved?.type==="compaction");
			assert.equal(saved.firstKeptEntryId,kept);
			assert.match(result.summary,/停止部署/);
			for (const heading of ["当前目标与范围","用户约束与明确停止项","已完成与已核验结论","进行中与未完成事项","失败记录与未核验风险","关键文件与历史回查索引"]) assert.ok(result.summary.includes(`## ${heading}`));
			await disposeSession(reopened);
			reopened = await open(targets[0]);
			const request = "重开后继续验收";
			const persisted = reopened.sessionManager.buildSessionProjection().messages;
			const expected = renderFreshInput(convertToLlm([...persisted,{role:"user",content:request,timestamp:5}]));
			const { memory } = splitTurnMemory(reopened.systemPrompt);
			const input = blocksToPlainText(withTurnMemory(expected,memory), AGY_IMAGE_HINT);
			selectScenario("meta");
			await promptSession(reopened,request);
			const sent = trace().findLast(row=>row.event==="turn");
			assert.equal(sent?.text,input);
			assert.ok(input.length <= 60_000 && input.split(AGY_IMAGE_HINT).length - 1 === images.length);
			assert.equal(JSON.parse(lastAssistantText(reopened)).first,input);
			const baseline = blocksToPlainText(withTurnMemory(renderFreshInput(convertToLlm([persisted[0],...originalTail,{role:"user",content:request,timestamp:5}])),memory),AGY_IMAGE_HINT);
			assert.ok(baseline.length > 60_000);
			console.log(`STAGE1_AGY ${JSON.stringify({baselineChars:baseline.length,inputChars:input.length,sdkCutMoved:sdkCut!==kept,images:images.length,success:true})}`);
		} finally { await disposeSession(reopened); }
	});
});
