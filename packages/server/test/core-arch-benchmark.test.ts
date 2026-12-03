import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { memory } from "../src/memory/index.ts";
import { extensionsFor } from "../src/agent-runtime/extensions.ts";
import { createPiSession, disposeSession, PiModels, Type } from "../src/pi-adapter/index.ts";
import { MOCK_MODEL, MOCK_PROVIDER, registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { deferPackTools, toolPackOf } from "../src/pi-adapter/tool-packs.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

const emit = (kind: string, value: unknown) => {
 if (process.env.PIA_CORE_ARCH_BENCHMARK) console.log(`STAGE4_${kind} ${JSON.stringify(value)}`);
};

test("架构基准：40 条记忆的选择率和字符数", async () => {
 const agent = "memory-benchmark";
 const core = ["用户叫阿蓝", "用户住在上海", "用户偏好简洁回答", "用户的时区是 Asia/Shanghai"];
 const noise = Array.from({ length: 30 }, (_, i) => `影视项目${i}采用合成规则作为参考`);
 const topic = Array.from({ length: 6 }, (_, i) => `画布验收方案第${i}版采用蓝色主题`);
 for (const text of [...core, ...noise, ...topic]) await memory.remember(agent, null, { content: text, scope: "user", ...(core.includes(text) ? {} : { category: "project" as const }) });
 const all = await memory.list(agent, null);
 assert.equal(all.length, 40);
 const flat = all.map(r => `- [${r.id}] (user) ${r.text}`).join("\n");
 const context = await memory.context(agent, null, "画布验收方案");
 const noiseExcluded = noise.filter(text => !context.includes(text)).length;
 const topicHits = topic.filter(text => context.includes(text)).length;
 const coreHits = core.filter(text => context.includes(text)).length;
 assert.equal(noiseExcluded, 30);
 assert.equal(topicHits, 5, "话题配额为五条，不能用噪音凑数");
 assert.ok(coreHits > 0 && context.length < flat.length);
 emit("MEMORY", { inputRows: all.length, flatChars: flat.length, contextChars: context.length, noiseExcluded, noise: noise.length, topicHits, topic: topic.length, coreHits, core: core.length });
});

test("架构基准：主会话与帮手默认工具相对可展开集合", async () => {
 const models = await PiModels.create({ credentials: memoryCredentialStore(), modelsPath: null, allowNetwork: false });
 await registerMockProvider(models);
 const cwd = join(config.workspaceRoot, "tool-benchmark"); mkdirSync(cwd, { recursive: true });
 for (const helper of [false, true]) {
  const id = "tool-benchmark";
  const extensions = await extensionsFor(id, null, helper ? id : null, { allowSpawn: true, ...(helper ? { subagentId: id } : {}) });
  // Supplement only the disconnected driver surface. There are no driver calls or external accounts.
  extensions.push({ name: "offline-driver-fixtures", factory: deferPackTools(pi => {
   for (const name of ["mcp__hostpc__fixture", "mcp__computer__fixture"]) pi.registerTool({ name, label: name, description: "Offline driver placeholder", parameters: Type.Object({}), async execute() { throw new Error("benchmark must not execute fixtures"); } });
  }, helper) });
  const s = await createPiSession({ models, cwd, agentDir: join(cwd, "agent"), sessionDir: join(cwd, "sessions"), model: { provider: MOCK_PROVIDER, id: MOCK_MODEL }, systemPromptAppend: [], inMemorySession: true, extensions });
  try {
   const active = new Set(s.getActiveToolNames());
   const available = s.getAllTools();
   const deferred = available.filter(tool => tool.exposure === "deferred" && toolPackOf(tool.name) && !active.has(tool.name));
   assert.ok(deferred.length > 0);
   for (const pack of ["browser", "hostpc", "computer", "skills", ...(helper ? [] : ["automation"])]) assert.ok(deferred.some(tool => toolPackOf(tool.name) === pack), pack);
   assert.equal(deferred.some(tool => toolPackOf(tool.name) === "automation"), !helper);
   emit("TOOLS", { role: helper ? "helper" : "main", defaults: active.size, expanded: active.size + deferred.length, fixtureDriverTools: 2 });
  } finally { await disposeSession(s); }
 }
});
