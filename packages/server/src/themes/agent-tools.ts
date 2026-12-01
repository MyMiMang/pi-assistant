import type { ExtensionFactory } from "../pi-adapter/index.ts";
import { Type } from "typebox";
import { describeThemeSchema, THEME_STARTER_TEMPLATE } from "@pi-assistant/shared";
import { themeStore, ThemeStoreError, type ThemeStore } from "./store.ts";
import { previewTheme } from "./actions.ts";

const reply = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: undefined, isError });
/** 注册经公开 Extension API；工具包代理统一设置 deferred，不增加首轮工具面。 */
export function themeTools(agentId: string, getStore: () => ThemeStore = themeStore): ExtensionFactory {
 return pi => {
  const run = (fn: () => unknown) => {
   try { return reply(fn()); }
   catch (error) { return reply({ ok: false, errors: error instanceof ThemeStoreError ? error.errors : [{ message: String(error) }] }, true); }
  };
  pi.registerTool({
   name: "theme_spec", label: "主题创作规范", description: "读取安全主题规范、黑白起始模板、主题目录和已保存主题摘要。先读规范再创作；只按用户明确要求预览或修改外观。",
   parameters: Type.Object({}), annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
   async execute() { return run(() => ({ schema: describeThemeSchema(), starterTemplate: THEME_STARTER_TEMPLATE, themesDir: getStore().themesDir(), themes: getStore().list().map(({ id, name, updatedAt }) => ({ id, name, updatedAt })) })); },
  });
  pi.registerTool({
   name: "theme_preview", label: "预览主题", description: "校验并广播临时主题预览，不保存到磁盘；clear=true 取消预览。仅按用户要求操作。",
   parameters: Type.Object({ manifest: Type.Optional(Type.Unknown()), clear: Type.Optional(Type.Boolean()) }),
   annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
   async execute(_id, params) { return run(() => previewTheme(params, agentId)); },
  });
  pi.registerTool({
   name: "theme_save", label: "保存主题", description: "保存合法主题并默认预览（不自动应用）；同 id 覆盖必须明确 overwrite=true。禁止覆盖内置主题。",
   parameters: Type.Object({ manifest: Type.Unknown(), overwrite: Type.Optional(Type.Boolean()), preview: Type.Optional(Type.Boolean()) }),
   annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
   async execute(_id, params) { return run(() => {
    const result = getStore().save(params.manifest, params.overwrite === true);
    if (params.preview !== false) previewTheme({ manifest: result.manifest }, agentId);
    return result;
   }); },
  });
  pi.registerTool({
   name: "theme_delete", label: "删除主题", description: "按用户明确要求删除自定义主题；内置主题不可删除。",
   parameters: Type.Object({ id: Type.String() }), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
   async execute(_id, params) { return run(() => ({ ok: true, removed: getStore().remove(params.id) })); },
  });
 };
}
