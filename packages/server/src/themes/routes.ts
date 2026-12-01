import { Hono } from "hono";
import { describeThemeSchema, type ThemeDraftRequest } from "@pi-assistant/shared";
import { themeStore, ThemeStoreError, themeError, type ThemeStore } from "./store.ts";
import { applyTheme, previewTheme } from "./actions.ts";

// biome-ignore lint/suspicious/noExplicitAny: 与其他 mount 路由一致
export function mountThemeRoutes(host: Hono<any>, getStore: () => ThemeStore = themeStore) {
 const app = new Hono();
 app.post("/api/themes/draft", async c => {
  const body = await c.req.json<ThemeDraftRequest>().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "invalid_body" }, 400);
  const { draftTheme } = await import("./index.ts");
  return c.json(await draftTheme(body, { signal: c.req.raw.signal }));
 });
 app.get("/api/themes", c => c.json({ themes: getStore().list(), themesDir: getStore().themesDir() }));
 app.get("/api/themes/schema", c => c.json(describeThemeSchema()));
 app.onError((error, c) => {
  if (error instanceof ThemeStoreError) return c.json({ ok: false, errors: error.errors }, 400);
  throw error;
 });
 // 解析失败也返回统一字段错误，不把非法 JSON 当作空主题。
 const bodyOf = async (req: { json(): Promise<unknown> }) => {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) themeError("请求必须是 JSON 对象", "");
  return body as Record<string, unknown>;
 };
 app.post("/api/themes", async c => c.json(getStore().save((await bodyOf(c.req)).manifest)));
 app.put("/api/themes/:id", async c => {
  const body = await bodyOf(c.req);
  if (!body.manifest || typeof body.manifest !== "object" || Array.isArray(body.manifest)) themeError("manifest 必须是对象", "manifest");
  return c.json(getStore().save({ ...body.manifest, id: c.req.param("id") }));
 });
 app.post("/api/themes/migrate", async c => {
  const body = await bodyOf(c.req);
  if (!Array.isArray(body.themes)) themeError("themes 必须是数组", "themes");
  return c.json(getStore().importMany(body.themes));
 });
 app.delete("/api/themes/:id", c => c.json({ ok: true, removed: getStore().remove(c.req.param("id")) }));
 app.post("/api/themes/preview", async c => c.json(previewTheme(await bodyOf(c.req))));
 app.post("/api/themes/apply", async c => c.json(applyTheme(await bodyOf(c.req), getStore())));
 host.route("/", app);
}
