import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describeThemeSchema, THEME_STARTER_TEMPLATE, validateThemeManifest } from "@pi-assistant/shared";
import { ThemeStore, BUILTIN_THEME_IDS } from "../src/themes/store.ts";
import { mountThemeRoutes } from "../src/themes/routes.ts";
import { themeTools } from "../src/themes/agent-tools.ts";
import { deferPackTools, toolPackOf } from "../src/pi-adapter/tool-packs.ts";
import { bus } from "../src/bus.ts";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

const manifest = (id = "test-theme") => ({ ...structuredClone(THEME_STARTER_TEMPLATE), id });
function fixture(t: { after(fn: () => void): void }) {
 const dir = mkdtempSync(join(tmpdir(), "theme-store-"));
 const warnings: string[] = [];
 let changes = 0;
 const store = new ThemeStore(dir, () => changes++, message => warnings.push(message));
 t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
 const app = new Hono(); mountThemeRoutes(app, () => store);
 const request = (path: string, body?: unknown, method = "POST") => app.request(`/api/themes${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
 return { dir, store, app, request, warnings, changes: () => changes };
}

test("规范黑白模板合法；danger 可选且危险 CSS/JS/url fail-closed", () => {
 assert.equal(validateThemeManifest(THEME_STARTER_TEMPLATE).ok, true);
 assert.equal(describeThemeSchema().version, 1);
 assert.ok(describeThemeSchema().optionalColors.includes("--danger"));
 const old = manifest(); delete old.modes.light["--danger"]; delete old.modes.dark["--danger"];
 assert.equal(validateThemeManifest(old).ok, true);
 for (const value of ["url(https://x)", "red;display:none", "expression(alert(1))", "@import x", "<script>", "var(--x)"]) {
  const bad = manifest(); bad.modes.light["--danger"] = value;
  assert.equal(validateThemeManifest(bad).ok, false, value);
 }
 assert.equal(validateThemeManifest({ ...manifest(), css: "body{}" }).ok, false);
});

test("库存原子写、重读校验、坏文件跳过、内置保护、迁移幂等", t => {
 const { store, warnings } = fixture(t);
 assert.deepEqual(store.list(), []);
 assert.equal(store.save(manifest()).ok, true);
 assert.equal(store.get("test-theme")?.id, "test-theme");
 assert.throws(() => store.save(manifest(), false));
 assert.deepEqual(readdirSync(store.themesDir()), ["test-theme.json"]);
 for (const id of BUILTIN_THEME_IDS) { assert.throws(() => store.save(manifest(id))); assert.throws(() => store.remove(id)); }
 for (const id of ["../escape", "", "a".repeat(65)]) assert.throws(() => store.get(id));
 assert.equal(store.importMany([manifest(), manifest("second")]).imported, 1);
 assert.equal(store.importMany([manifest(), manifest("second")]).imported, 0);
 writeFileSync(join(store.themesDir(), "broken.json"), "{");
 writeFileSync(join(store.themesDir(), "mismatch.json"), JSON.stringify(manifest()));
 assert.equal(store.list().length, 2); assert.equal(warnings.length, 2);
 assert.equal(store.remove("second"), true); assert.equal(store.remove("second"), false);
});

test("路由预览不落盘、清除广播、保存锁 id、迁移幂等、非法请求400", async t => {
 const { store, request, app } = fixture(t);
 const events: { type: string; [key: string]: unknown }[] = [];
 const off = bus.on(e => events.push(e)); t.after(off);
 assert.equal((await request("/preview", { manifest: manifest() })).status, 200);
 assert.equal(existsSync(store.themesDir()), false);
 assert.equal(events.at(-1)?.type, "themes.preview");
 await request("/preview", { manifest: manifest(), source: "developer", agentId: "design-agent" });
 assert.equal(events.at(-1)?.source, "developer");
 assert.equal(events.at(-1)?.agentId, "design-agent");
 await request("/preview", { clear: true }); assert.equal(events.at(-1)?.clear, true);
 assert.equal((await request("", { manifest: manifest() })).status, 200);
 const locked = await request("/locked", { manifest: manifest("other") }, "PUT");
 assert.equal((await locked.json()).manifest.id, "locked");
 assert.equal((await request("/migrate", { themes: [manifest("migrated")] })).status, 200);
 assert.equal((await (await request("/migrate", { themes: [manifest("migrated")] })).json()).imported, 0);
 for (const id of BUILTIN_THEME_IDS) assert.equal((await request(`/${id}`, undefined, "DELETE")).status, 400);
 assert.equal((await request("/apply", { skin: "default", mode: "system" })).status, 200);
 assert.equal(events.at(-1)?.type, "themes.apply");
 assert.equal((await request("/apply", { skin: "default", accent: "url(x)" })).status, 400);
 assert.equal((await request("/preview", { manifest: {} })).status, 400);
 assert.equal((await app.request("/api/themes", { method: "POST", body: "{" })).status, 400);
 assert.equal((await request("/schema", undefined, "GET")).status, 200);
 assert.equal((await (await request("", undefined, "GET")).json()).themes.length, 3);
});

test("工具延迟曝光、agent 预览来源、覆盖显式、删除标注", async t => {
 const { store } = fixture(t);
 const tools: ToolDefinition[] = [];
 await deferPackTools(themeTools("agent-test", () => store))({ registerTool(tool: ToolDefinition) { tools.push(tool); } } as ExtensionAPI);
 assert.equal(tools.length, 4);
 for (const tool of tools) { assert.equal(tool.exposure, "deferred"); assert.equal(tool.defaultActive, false); assert.equal(toolPackOf(tool.name), "themes"); }
 assert.equal(tools.find(tool => tool.name === "theme_delete")?.annotations?.destructiveHint, true);
 const events: { type: string; [key: string]: unknown }[] = [];
 const off = bus.on(e => events.push(e)); t.after(off);
 const invoke = (name: string, params: unknown) => tools.find(tool => tool.name === name)!.execute("call", params as never, undefined, undefined, {} as never);
 await invoke("theme_preview", { manifest: manifest() });
 assert.equal(events.at(-1)?.agentId, "agent-test"); assert.equal(events.at(-1)?.source, "agent");
 assert.equal(store.list().length, 0);
 await invoke("theme_save", { manifest: manifest() });
 const rejected = await invoke("theme_save", { manifest: manifest() });
 assert.match(JSON.stringify(rejected), /overwrite/);
 await invoke("theme_save", { manifest: manifest(), overwrite: true, preview: false });
 assert.equal(store.list().length, 1);
});

test("监听 EACCES 与 readdir 竞态不导致启动或 list 报错", t => {
 const dir = mkdtempSync(join(tmpdir(), "theme-watch-error-"));
 const warnings: string[] = [];
 const originalWatch = fs.watch, originalRead = fs.readdirSync;
 t.after(() => { fs.watch = originalWatch; fs.readdirSync = originalRead; syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); });
 fs.watch = (() => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); }) as typeof fs.watch;
 syncBuiltinESMExports();
 const store = new ThemeStore(dir, () => {}, message => warnings.push(message)); t.after(() => store.close());
 assert.equal(warnings.length, 1);
 mkdirSync(store.themesDir());
 fs.readdirSync = (() => { throw Object.assign(new Error("removed during read"), { code: "ENOENT" }); }) as typeof fs.readdirSync;
 syncBuiltinESMExports();
 assert.deepEqual(store.list(), []); assert.equal(warnings.length, 2);
 fs.watch = originalWatch; fs.readdirSync = originalRead; syncBuiltinESMExports();
});

test("fs.watch 防抖且 close 清理待发事件", async t => {
 const { store, changes } = fixture(t);
 // macOS 上新建目录和文件可能分批通知；先让初始化完成，再单独测外部写入。
 store.save(manifest());
 await new Promise(resolve => setTimeout(resolve, 800));
 const before = changes();
 assert.ok(before > 0);
 writeFileSync(join(store.themesDir(), "external.json"), JSON.stringify(manifest("external")));
 // 保留原 400 ms 防抖窗口。仅在系统事件迟到时继续等，不放宽通知次数或 close 断言。
 await new Promise(resolve => setTimeout(resolve, 400));
 const deadline = Date.now() + 3000;
 while (changes() === before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
 assert.equal(changes(), before + 1);
 store.save(manifest("pending")); store.close();
 await new Promise(resolve => setTimeout(resolve, 400));
 assert.equal(changes(), before + 1);
});
