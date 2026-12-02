import "./setup.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { Hono } from "hono";
import { customProviders, initModels, models } from "../src/models.ts";
import { mountModelRoutes } from "../src/routes/models.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config.ts";
import { effectiveRelayModel, piThinkingMap, sdkThinkingToLevels } from "../src/pi-adapter/relay-capabilities.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

await initModels(memoryCredentialStore());
const app = new Hono<Parameters<typeof mountModelRoutes>[0] extends Hono<infer E> ? E : never>();
mountModelRoutes(app);
test("静态十模板区分云渠道和免密钥本机渠道", async () => {
 const response = await app.request("/api/models/custom/presets");
 const { presets } = await response.json();
 assert.equal(presets.length, 10);
 assert.equal(new Set(presets.map((p: { id: string }) => p.id)).size, 10);
 assert.deepEqual(presets.slice(-2).map((p: { category: string; noKey: boolean }) => [p.category, p.noKey]), [["local", true], ["local", true]]);
 assert.ok(presets.slice(0, 8).every((p: { category: string; noKey?: boolean }) => p.category === "popular" && !p.noKey));
});

test("模型批量 PATCH 全量校验后一次保存，保留连接和无关模型", async () => {
 const p = await customProviders.save(null, { name: "PATCH fixture", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", noKey: true, headers: [{ name: "x-fixture", value: "synthetic" }], models: [{ id: "fixture-a" }, { id: "fixture-b" }, { id: "fixture-remove" }] });
 const patch = (body: unknown) => app.request(`/api/models/custom/${p.id}/models`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
 const file = () => JSON.parse(readFileSync(join(config.dataDir, "models.json"), "utf8")).providers[p.id];
 try {
  const before = file();
  const bad = await patch({ updates: [{ id: "fixture-a", reasoning: true }, { id: "absent", vision: true }] });
  assert.equal(bad.status, 400);
  assert.deepEqual(file(), before);
  assert.deepEqual(customProviders.list().find((x) => x.id === p.id)?.models, p.models);
  const res = await patch({ updates: [{ id: "fixture-a", reasoning: true, vision: true, thinkingLevelMap: { high: "custom_high" }, thinkingLevels: ["off", "low", "high"] }], add: [{ id: "fixture-new" }], remove: ["fixture-remove"] });
  assert.equal(res.status, 200);
  const { provider: saved } = await res.json();
  assert.equal(saved.baseUrl, p.baseUrl);
  assert.deepEqual(saved.headerNames, p.headerNames);
  const a = saved.models.find((m: { id: string }) => m.id === "fixture-a");
  assert.equal(a.apiEffective, p.api);
  assert.equal(a.baseUrlEffective, p.baseUrl);
  assert.equal(a.effectiveCapability.visionSource, "手动");
  const { models: _beforeModels, ...connection } = before;
  const { models: next, ...nextConnection } = file();
  assert.deepEqual(nextConnection, connection);
  assert.deepEqual(next.find((m: { id: string }) => m.id === "fixture-b"), before.models.find((m: { id: string }) => m.id === "fixture-b"));
  const map = next.find((m: { id: string }) => m.id === "fixture-a").thinkingLevelMap;
  assert.equal(Object.hasOwn(map, "off"), false);
  assert.equal(map.high, "custom_high");
  assert.equal(map.medium, null);
  const reset = await patch({ updates: [{ id: "fixture-a", vision: null, reasoning: null, thinkingLevelMap: null, capabilities: null }] });
  assert.equal(reset.status, 200);
  const automatic = (await reset.json()).provider.models.find((m: { id: string }) => m.id === "fixture-a");
  assert.equal(automatic.effectiveCapability.vision, undefined);
  assert.equal(automatic.effectiveCapability.reasoning, undefined);
  assert.equal((await patch({ updates: [{ id: "fixture-a", baseUrl: "https://invalid.test" }] })).status, 400);
 } finally { await customProviders.remove(p.id); }
});

for (const api of ["openai-completions", "openai-responses", "auto", "anthropic-messages"]) test(`已知模型预设适用全部协议：${api}`, async () => {
 const p = await customProviders.save(null, { name: `preset ${api}`, api, baseUrl: "http://127.0.0.1:1/v1", noKey: true, models: [{ id: "deepseek-r1" }, { id: "fixture-unknown-820" }] });
 try {
  assert.equal(p.models[0].reasoning, true);
  assert.ok(p.models[0].thinkingLevelMap);
  assert.equal(p.models[1].reasoning, undefined);
  assert.equal(p.models[1].thinkingLevelMap, undefined);
 } finally { await customProviders.remove(p.id); }
});

test("列表仅提供 boolean reasoning 时不捏造档位或档位来源", () => {
 const api = "openai-completions", baseUrl = "https://fixture.invalid/v1", id = "fixture/boolean-only-r164";
 const m = { id, listEvidence: { provider: "custom-fixture", model: id, api, baseUrl, reasoning: true } };
 const p = { id: "custom-fixture", api, baseUrl, name: "fixture", models: [m], noKey: true, headerNames: [], createdAt: 0 };
 const result = effectiveRelayModel(p, m);
 assert.equal(result.reasoning, true);
 assert.ok(result.effectiveCapability);
 assert.equal(result.effectiveCapability.reasoningSource, "/models");
 assert.equal(result.thinkingLevelMap, undefined);
 assert.equal(result.effectiveCapability.levels, undefined);
 assert.equal(result.effectiveCapability.levelsSource, undefined);
});

test("SDK 映射转能力档位：补默认、保留协议值、禁用与空白不过关，输入不变", () => {
 const cases: { sdk: Record<string, string | null>; levels: Record<string, string | null> }[] = [
  { sdk: {}, levels: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high" } },
  { sdk: { xhigh: "xhigh", max: "max" }, levels: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } },
  { sdk: { off: null, minimal: null, xhigh: "extra", max: "maximum" }, levels: { low: "low", medium: "medium", high: "high", xhigh: "extra", max: "maximum" } },
  { sdk: { off: "none", minimal: null, xhigh: null, max: null }, levels: { off: "none", low: "low", medium: "medium", high: "high" } },
  { sdk: { off: " none ", minimal: "tiny", low: " low_value ", medium: "balanced", high: "deep", xhigh: "extra", max: "maximum" }, levels: { off: " none ", minimal: "tiny", low: " low_value ", medium: "balanced", high: "deep", xhigh: "extra", max: "maximum" } },
  { sdk: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null }, levels: {} },
  { sdk: { off: " ", minimal: "", low: "\t", medium: "\n", high: "  ", xhigh: "", max: "\r\n" }, levels: {} },
  { sdk: { unsupported: "value" }, levels: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high" } },
 ];
 for (const { sdk, levels } of cases) {
  const before = structuredClone(sdk);
  assert.deepEqual(sdkThinkingToLevels(Object.freeze(sdk)), levels, JSON.stringify(sdk));
  assert.deepEqual(sdk, before, "不修改 SDK 目录原始映射");
 }
});

test("能力优先级与 SDK off 参数省略合同", () => {
 const api = "openai-responses", baseUrl = "https://fixture.invalid/v1";
 const m = { id: "fixture", reasoning: true, reasoningAuto: true, input: ["text", "image"] as ("text" | "image")[], inputAuto: true, thinkingLevelMap: { off: null, low: "low" }, thinkingLevelSource: "默认预设", listEvidence: { provider: "custom-fixture", model: "fixture", api, baseUrl, reasoning: true } };
 const p = { id: "custom-fixture", api, baseUrl, name: "fixture", models: [m], noKey: true, headerNames: [], createdAt: 0, capabilityScope: { api, baseUrl, source: "fixture", appliesTo: "all-chat" as const, defaults: { reasoning: false }, exceptions: { fixture: { reasoning: false } } } };
 assert.equal(effectiveRelayModel(p, m).reasoning, false);
 assert.equal(effectiveRelayModel(p, { ...m, reasoningAuto: false }).reasoning, true);
 assert.equal(effectiveRelayModel({ ...p, capabilityScope: { ...p.capabilityScope, exceptions: {} } }, m).effectiveCapability?.reasoningSource, "/models");
 assert.deepEqual(piThinkingMap({ off: null, low: "low" }), { minimal: null, low: "low", medium: null, high: null, xhigh: null, max: null });
 assert.equal(piThinkingMap({ high: "high" }).off, null);
 assert.equal(piThinkingMap({ off: "none", max: "max" }).off, "none");
});

test("添加前预览按当前保存的渠道投影，不写库存、不探测、不猜同名", async () => {
 const api = "openai-completions", baseUrl = "http://127.0.0.1:1/v1";
 const input = { name: "预览 fixture", api, baseUrl, noKey: true, models: [{ id: "fixture-existing" }] };
 const a = await customProviders.save(null, { ...input, capabilityScope: { api, baseUrl, source: "合成声明", appliesTo: "all-chat", defaults: { vision: true, reasoning: true, levels: { xhigh: "fixture_extreme", max: "fixture_limit" } }, exceptions: { "fixture-limited": { vision: false, reasoning: false } } } });
 const b = await customProviders.save(null, { ...input, name: "另一渠道" });
 const preview = async (id: string, modelId: string) => {
  const r = await app.request(`/api/models/custom/${id}/add-preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modelId }) });
  assert.equal(r.status, 200);
  return (await r.json()).model.effectiveCapability;
 };
 try {
  assert.deepEqual((await preview(a.id, "fixture-unlisted-new")).levels, { xhigh: "fixture_extreme", max: "fixture_limit" });
  assert.equal((await preview(a.id, "fixture-limited")).vision, false);
  assert.equal((await preview(b.id, "fixture-unlisted-new")).vision, undefined);
  assert.deepEqual(customProviders.list().find(p => p.id === a.id)?.models.map(m => m.id), ["fixture-existing"]);
 } finally { await customProviders.remove(a.id); await customProviders.remove(b.id); }
});

test("自动协议只向已保存的实际列表地址刷新，证据不能带到切换后的端点", async () => {
 const hits: string[] = [];
 const upstream = createServer((req, res) => {
  hits.push(req.url ?? "");
  res.end(JSON.stringify({ data: [{ id: "fixture-future-auto", ...(req.url === "/actual/models" ? { input: ["text", "image"], reasoning: true } : {}) }] }));
 });
 await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
 const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
 const input = { name: "自动列表地址", api: "auto", baseUrl, noKey: true, protocolUrls: { "openai-completions": `${baseUrl}/actual` } };
 const id = "fixture-future-auto";
 let providerId: string | undefined;
 try {
  const saved = await customProviders.save(null, { ...input, models: [{ id }] });
  providerId = saved.id;
  const result = await app.request("http://localhost/api/models/custom/fetch-models", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: saved.id, api: "auto", baseUrl }) });
  assert.equal(result.status, 200);
  const { models: fetched } = await result.json();
  assert.deepEqual(hits, ["/actual/models"]);
  assert.equal(fetched[0].listEvidence.baseUrl, `${baseUrl}/actual`);
  await customProviders.save(saved.id, { ...input, models: fetched });
  assert.deepEqual(models.getModel(saved.id, id)?.input, ["text", "image"]);
  await customProviders.save(saved.id, { ...input, protocolUrls: { "openai-completions": `${baseUrl}/other` }, models: fetched });
  assert.deepEqual(models.getModel(saved.id, id)?.input, ["text"]);
  assert.deepEqual(hits, ["/actual/models"]);
 } finally {
  if (providerId) await customProviders.remove(providerId);
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
 }
});

for (const api of ["openai-completions", "openai-responses"]) test(`channel facts: ${api}`, async () => {
 const ids = ["glass-ibis-87071", "copper-moon-89402", "amber-kite-77003", "slate-delta-80562"];
 let refreshed = false;
 const upstream = createServer((req, res) => {
  assert.match(req.url ?? "", /\/models$/);
  res.end(JSON.stringify({ data: ids.map((id, i) => ({ id, ...(i === 3 ? { input: refreshed ? ["text"] : ["text", "image"], reasoning: !refreshed, thinkingLevelMap: { max: "untrusted" } } : {}) })) }));
 });
 await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
 try {
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const input = { name: `Stage one ${api}`, api, baseUrl, noKey: true };
  const fetched = await customProviders.fetchModels(input);
  const a = await customProviders.save(null, { ...input, models: fetched, capabilityScope: { api, baseUrl, source: "Fixture documentation", appliesTo: "all-chat", defaults: { vision: true, reasoning: true, levels: { high: "fixture_high", off: null } }, exceptions: { [ids[2]]: { vision: false, reasoning: false } } } });
  const b = await customProviders.save(null, { ...input, name: `${input.name} B`, models: [{ id: ids[0] }, { ...a.models.find((m) => m.id === ids[3])! }] });
  const row = async (id: string, provider = a.id) => (await (await app.request("http://localhost/api/models")).json()).find((m: { provider: string; id: string }) => m.provider === provider && m.id === id);
  for (const id of ids.slice(0, 2)) {
   const dto = await row(id);
   assert.equal(dto.effectiveCapability.visionSource, "渠道范围");
   assert.equal(dto.effectiveCapability.off, "omit");
   assert.deepEqual(dto.thinking, ["off", "high"]);
   assert.deepEqual(models.getModel(a.id, id)?.input, ["text", "image"]);
   assert.equal(dto.thinkingLevelMap.high, "fixture_high");
  }
  assert.equal((await row(ids[2])).effectiveCapability.vision, false);
  assert.deepEqual(models.getModel(a.id, ids[2])?.input, ["text"]);
  assert.equal((await row(ids[0], b.id)).effectiveCapability.vision, undefined);
  assert.equal((await row(ids[3], b.id)).effectiveCapability.reasoning, undefined);
  assert.equal((await row(ids[3])).effectiveCapability.reasoningSource, "/models");
  await customProviders.save(a.id, { ...input, models: a.models.map((m) => m.id === ids[3] ? { ...m, visionOverride: true, reasoning: true, thinkingLevelSource: "user", thinkingLevelMap: { low: "manual", off: "confirmed_off" } } : m) });
  refreshed = true;
  const refresh = await customProviders.fetchModels({ ...input, id: a.id });
  const manual = customProviders.list().find((p) => p.id === a.id)!;
  const merged = manual.models.map((m) => ({ ...m, listEvidence: refresh.find((x) => x.id === m.id)?.listEvidence }));
  await customProviders.save(a.id, { ...input, models: merged });
  assert.equal((await row(ids[3])).effectiveCapability.off, "value");
  assert.deepEqual((await row(ids[3])).thinking, ["off", "low"]);
  await customProviders.save(a.id, { ...input, models: merged.map((m) => m.id === ids[3] ? { ...m, visionOverride: null, reasoning: undefined, thinkingLevelSource: undefined, thinkingLevelMap: undefined } : m) });
  assert.equal((await row(ids[3])).effectiveCapability.visionSource, "/models");
  assert.equal((await row(ids[3])).reasoning, false);
  const saved = customProviders.list().find((p) => p.id === a.id)!;
  for (const change of [{ api: api === "openai-completions" ? "openai-responses" : "openai-completions" }, { baseUrl: `${baseUrl}/other` }]) {
   await customProviders.save(a.id, { ...input, ...change, models: saved.models });
   assert.equal((await row(ids[0])).effectiveCapability.vision, undefined);
   assert.equal((await row(ids[3])).reasoning, undefined);
   assert.deepEqual(models.getModel(a.id, ids[0])?.input, ["text"]);
  }
 } finally { await new Promise<void>((resolve) => upstream.close(() => resolve())); }
});
