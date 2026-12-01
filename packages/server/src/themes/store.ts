import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { validateThemeManifest, type ThemeError, type ThemeManifestV1 } from "@pi-assistant/shared";
import { config } from "../config.ts";
import { bus } from "../bus.ts";

export const BUILTIN_THEME_IDS = new Set(["default", "warm", "noir", "glass", "pixel", "linear"]);
export const isThemeId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
export class ThemeStoreError extends Error {
 constructor(public errors: ThemeError[]) { super(errors.map(e => e.message).join("；")); }
}
export function themeError(message: string, path = "id"): never {
 throw new ThemeStoreError([{ path, code: "value", message }]);
}

/** 唯一主题库存；同步事务防止同进程的迁移/保存互相覆盖。 */
export class ThemeStore {
 private readonly directory: string;
 themesDir() { return this.directory; }
 private watcher?: FSWatcher;
 private parentWatcher?: FSWatcher;
 private timer?: ReturnType<typeof setTimeout>;
 private closed = false;
 constructor(dataDir: string, private changed = () => bus.emit({ type: "themes.changed" }), private warn = (message: string) => console.warn(message)) {
  this.directory = join(dataDir, "themes");
  this.startWatch();
  if (existsSync(dataDir)) try {
   this.parentWatcher = watch(dataDir, { persistent: false }, (_event, name) => {
    if (name?.toString() === "themes") { this.watcher?.close(); this.watcher = undefined; this.startWatch(); this.notify(); }
   });
   this.parentWatcher.on("error", error => this.warn(`主题目录监听失败：${error.message}`));
  } catch (error) { this.warn(`主题目录监听失败：${String(error)}`); }
 }
 private startWatch() {
  if (this.closed || this.watcher || !existsSync(this.directory)) return;
  try {
   this.watcher = watch(this.directory, { persistent: false }, (_event, name) => {
    if (!name || name.toString().endsWith(".json")) this.notify();
   });
   this.watcher.on("error", error => this.warn(`主题监听失败：${error.message}`));
  } catch (error) { this.warn(`主题监听失败：${String(error)}`); }
 }
 private notify() {
  if (this.closed) return;
  clearTimeout(this.timer);
  this.timer = setTimeout(() => { this.timer = undefined; this.changed(); }, 250);
  this.timer.unref();
 }
 private path(id: string, writable = false) {
  if (!isThemeId(id)) themeError("主题 id 非法");
  if (writable && BUILTIN_THEME_IDS.has(id)) themeError("不能覆盖或删除内置主题");
  return join(this.directory, `${id}.json`);
 }
 list(): ThemeManifestV1[] {
  if (!existsSync(this.directory)) return [];
  try {
   return readdirSync(this.directory).filter(n => n.endsWith(".json") && isThemeId(n.slice(0, -5))).sort().flatMap(n => {
    const manifest = this.get(n.slice(0, -5));
    return manifest ? [manifest] : [];
   });
  } catch (error) { this.warn(`读取主题目录失败：${String(error)}`); return []; }
 }
 get(id: string): ThemeManifestV1 | undefined {
  const path = this.path(id);
  if (BUILTIN_THEME_IDS.has(id) || !existsSync(path)) return undefined;
  try {
   if (!lstatSync(path).isFile()) throw new Error("不是普通文件");
   const result = validateThemeManifest(JSON.parse(readFileSync(path, "utf8")));
   if (!result.ok) throw new Error(result.errors.map(e => e.message).join("；"));
   if (result.manifest.id !== id) throw new Error("文件名与 id 不一致");
   return result.manifest;
  } catch (error) { this.warn(`跳过损坏主题 ${id}：${String(error)}`); return undefined; }
 }
 save(input: unknown, overwrite = true) {
  const result = validateThemeManifest(input);
  if (!result.ok) throw new ThemeStoreError(result.errors);
  const path = this.path(result.manifest.id, true);
  if (!overwrite && existsSync(path)) themeError("主题 id 已存在；覆盖需明确指定 overwrite");
  mkdirSync(this.directory, { recursive: true });
  this.startWatch();
  const tmp = join(this.directory, `.${randomUUID()}.tmp`);
  try { writeFileSync(tmp, JSON.stringify(result.manifest, null, 2), { flag: "wx", mode: 0o600 }); renameSync(tmp, path); }
  finally { rmSync(tmp, { force: true }); }
  this.notify();
  return result;
 }
 importMany(inputs: unknown[]) {
  let imported = 0;
  for (const input of inputs) {
   const result = validateThemeManifest(input);
   if (!result.ok) { this.warn("跳过非法迁移主题"); continue; }
   const id = result.manifest.id;
   if (BUILTIN_THEME_IDS.has(id) || existsSync(this.path(id))) continue;
   this.save(result.manifest, false); imported++;
  }
  return { imported, themes: this.list() };
 }
 remove(id: string) {
  const path = this.path(id, true);
  const removed = existsSync(path);
  if (removed) { rmSync(path); this.notify(); }
  return removed;
 }
 close() { this.closed = true; clearTimeout(this.timer); this.watcher?.close(); this.parentWatcher?.close(); }
}
let singleton: ThemeStore | undefined;
export function themeStore() { return singleton ??= new ThemeStore(config.dataDir); }
export function closeThemeStore() { singleton?.close(); singleton = undefined; }
process.once("exit", closeThemeStore);
