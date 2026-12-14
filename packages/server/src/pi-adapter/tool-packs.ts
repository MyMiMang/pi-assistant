import { createToolSearchExtension, type ExtensionAPI, type ExtensionFactory, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setTimeout as delay } from "node:timers/promises";
import { collectDeferredTools, gatewayTarget } from "./cli-models/tool-gateway.ts";
import { channelCapabilities } from "./channel-capabilities.ts";

const packNames = ["browser", "hostpc", "computer", "automation", "skills", "email", "wechat", "image_gen", "themes"] as const;
type Pack = typeof packNames[number];
const guides: Record<Pack, string> = {
 themes: "主题创作：先读 theme_spec，只按用户要求预览、保存或删除；预览不等于应用，禁止任意 CSS/JS/url。",
 browser: "助理浏览器：先读页面结构再操作；页面变化后重读元素编号。提交、上传、付款等照常审批，登录与验证码交用户。",
 hostpc: `用户电脑：操作已授权的窗口或浏览器，不绕过审批。\n先用 list_apps / list_windows 找到准确的 pid 和 window_id，再用 get_window_state(query) 定向读结构；结构不足或必须用坐标时才加截图。同一窗口复读用 since:\"latest\"，element_token 使用当前快照的 <snapshot_id>:N，不猜、不复用旧令牌。\n已知的窗口动作交给 run_steps 成批执行，默认后台送达，不抢前台；遇到拒绝先看原因。只有确需前台且获用户同意时才升级。连续网页/应用操作优先用 hostpc_quick_open / hostpc_quick_steps。\n本机 Chrome / Edge 先用 get_browser_state 绑定窗口；仅在返回需连接或同意时调用 browser_prepare，再重新绑定。binding_quality=exact 且 mutation_allowed=true 才能操作。页面变化后重读 refs；驱动明确建议合成输入时才用 input_route:\"dom_event\"。上传和下载用 browser_set_input_files / browser_download，受原文件范围及审批约束。\n全程用同一 session，完成时 end_session；系统授权弹窗、登录、验证码交用户处理。用户拒绝、暂停或降权后立即停下，不换路径重试。`,
 computer: "助理电脑：未开机先用 computer_open。先读窗口结构再操作；缺少可读结构时再截图核对。提交、上传、付款等照常审批，登录交用户。",
 automation: "followup_schedule 受主动性和免打扰限制；进行中的任务本轮继续、派帮手或用 task_wait 持久等待（不受免打扰限制）。跟进失败或顺延要如实说明，不要承诺准点；重复执行用定时任务，不要循环轮询。",
 skills: "先查重。仅在用户同意后新增、替换或删除技能，遵守现有确认。",
 email: "发送前先写草稿，核对收件人和附件，经审批再发送。",
 wechat: "只打开用户授权的个人微信操作入口，登录交用户处理。",
 image_gen: "仅按用户要求生成或修改图片；不要在只问文字问题时调用。",
};
export function toolPackOf(name: string): Pack | undefined {
 if (/^theme_(spec|preview|save|delete)$/.test(name)) return "themes";
 if (/^browser_/.test(name)) return "browser";
 if (/^(hostpc_|mcp__hostpc__)/.test(name)) return "hostpc";
 if (/^(computer_|mcp__computer__|request_handoff$)/.test(name)) return "computer";
 if (/^(routine_|followup_|task_wait)/.test(name)) return "automation";
 if (/^skill_(search|save|propose|delete)$/.test(name)) return "skills";
 if (/^email_/.test(name)) return "email";
 if (name === "wechat_open") return "wechat";
 if (name === "generate_image") return "image_gen";
}

/** Change declaration, not implementation or authorization. Only wrap host-owned factories. */
export function deferPackTools(factory: ExtensionFactory, helper = false): ExtensionFactory {
 return pi => factory(new Proxy(pi, {
  get(target, key) {
   if (key === "registerTool") return (tool: ToolDefinition) => {
    const pack = toolPackOf(tool.name);
    if (helper && (pack === "automation" || /^(skill_propose|skill_delete|memory_review)$/.test(tool.name))) return;
    target.registerTool(tool.exposure === undefined && pack && tool.name !== "computer_open" ? { ...tool, exposure: "deferred", defaultActive: false } : tool);
   };
   if (key === "registerMcpServer") return ((name, config) => target.registerMcpServer(name, name === "hostpc" || name === "computer" ? { ...config, exposure: "deferred" } : config)) satisfies ExtensionAPI["registerMcpServer"];
   const value = Reflect.get(target,key,target);
   return typeof value === "function" ? value.bind(target) : value;
  },
 }));
}

export function toolPacksExtension(packs: readonly Pack[] = [], needs: readonly string[] = []): ExtensionFactory {
 return async pi => {
  // Capture the public SDK search definition so query uses its BM25 implementation.
  let search: ToolDefinition | undefined;
  await createToolSearchExtension()(new Proxy(pi,{ get(target,key) { return key === "registerTool" ? (tool: ToolDefinition) => {search = tool;} : Reflect.get(target,key,target); } }));
  const select = (requested: readonly Pack[], available = pi.getAllTools()) => {
   const active = new Set(pi.getActiveTools());
   for (const tool of available) {
    const pack = toolPackOf(tool.name);
    if (tool.exposure === "deferred" && pack && requested.includes(pack)) active.add(tool.name);
   }
   pi.setActiveTools([...active]);
  };
  const initial = packs.filter(p => needs.includes(p));
  let turn = 0;
  const lastActiveTurn = new Map<Pack, number>();
  const touched = new Set<Pack>();
  const touch = (pack: Pack) => { lastActiveTurn.set(pack, turn); touched.add(pack); };
  const gateway = (model: Parameters<typeof channelCapabilities>[0]) => {
   const c = channelCapabilities(model); return c.ownsContext && !c.nativeExecution;
  };
  const directory = (names: string[]) => pi.getAllTools().filter(t => names.includes(t.name)).map(t => {
   const schema = t.parameters as { properties?: Record<string, unknown>; required?: string[] };
   const args = Object.keys(schema.properties ?? {}).map(k => k + (schema.required?.includes(k) ? "*" : "")).join(", ");
   return `${t.name}(${args}): ${t.description.split(/[。\n]/)[0]}`;
  }).join("\n");
  const instruction = "请通过 run_pack_tool({ tool, arguments }) 调用上述能力包工具；核心工具直接调用，审批规则不变。";
  let initialHint: string | undefined;
  pi.on("before_agent_start", (event, ctx) => {
   touched.clear();
   select(initial);
   if (!initial.length || !gateway(ctx.model)) return;
   const hint = initialHint ?? directory(pi.getActiveTools().filter(name => name !== "computer_open" && initial.includes(toolPackOf(name)!)));
   if (!hint) return;
   initialHint = hint;
   return { systemPrompt: event.systemPrompt + "\n\n预置能力包：\n" + initialHint + "\n" + instruction };
  });
  const onTool = (e: { toolName: string }) => { const pack = toolPackOf(e.toolName); if (pack) touch(pack); };
  pi.on("tool_call", onTool);
  pi.on("tool_result", (event, ctx) => {
   onTool(event);
   if (event.toolName !== "tool_search" || event.isError || !gateway(ctx.model) || event.content.some(b => b.type === "text" && b.text.includes("run_pack_tool"))) return;
   const deferred = collectDeferredTools(pi.getAllTools());
   if (pi.getActiveTools().some(name => gatewayTarget(name, deferred))) return { content: [...event.content, { type: "text", text: instruction }] };
  });
  pi.on("agent_before_settle", event => {
   if (event.outcome !== "completed") return;
   turn++;
   const expired = new Set([...lastActiveTurn].filter(([p, last]) => !initial.includes(p) && !touched.has(p) && turn - last >= 3).map(([p]) => p));
   const deferred = new Set(pi.getAllTools().filter(t => t.exposure === "deferred" && expired.has(toolPackOf(t.name)!)).map(t => t.name));
   if (deferred.size) pi.setActiveTools(pi.getActiveTools().filter(name => !deferred.has(name)));
   for (const p of expired) lastActiveTurn.delete(p);
   // Activity in this completed turn starts a full three-turn idle window.
   for (const p of touched) lastActiveTurn.set(p, turn);
   touched.clear();
  });
  pi.registerTool({
   name:"activate_tools", label:"启用能力", exposure:"model-only", reachesTools:()=>"all",
   description:`按需启用能力。可用能力包：${packs.length ? packs.map(p=>`${p}（${guides[p].split("。")[0]}）`).join("；") : "无"}。用 query 搜索其他已配置的延迟工具；启用不代表操作已获批准。`,
   parameters:Type.Object({packs:Type.Optional(Type.Array(Type.String(),{maxItems:8})),query:Type.Optional(Type.String({maxLength:500}))}),
   async execute(id, params, signal, update, ctx) {
    const requested = [...new Set(params.packs ?? [])].filter((p): p is Pack => packs.includes(p as Pack));
    const deadline = Date.now() + 8000;
    let available = pi.getAllTools();
    while (requested.some(p => (p === "hostpc" || p === "computer") && !available.some(t => t.exposure === "deferred" && t.name.startsWith(`mcp__${p}__`))) && Date.now() < deadline) {
     if (requested.includes("computer") && available.some(t=>t.name==="computer_open") && !requested.includes("hostpc")) break;
     await delay(100, undefined, {signal});
     available = pi.getAllTools();
    }
    if (requested.length) { select(requested, available); for (const p of requested) touch(p); }
    const beforeSearch = new Set(pi.getActiveTools());
    const found = params.query?.trim() && search ? await search.execute(id,{query:params.query},signal,update,ctx) : undefined;
    const text = requested.map(p => {
     const enabled = pi.getActiveTools().filter(name=>toolPackOf(name)===p);
     return enabled.length ? `${p}：${enabled.join("、")}\n${guides[p]}` : `${p} 暂不可用或未连接。`;
    });
    if (found) for (const item of found.content) if (item.type === "text") text.push(item.text);
    const active = pi.getActiveTools();
    if (found) for (const name of active) { const pack = toolPackOf(name); if (pack && !beforeSearch.has(name)) touch(pack); }
    if (gateway(ctx.model)) {
     const deferred = collectDeferredTools(pi.getAllTools());
     const names = active.filter(name => gatewayTarget(name, deferred) && (requested.includes(toolPackOf(name)!) || !!found && !beforeSearch.has(name)));
     if (names.length) text.push(directory(names), instruction);
    }
    return {content:[{type:"text",text:text.join("\n\n") || "未找到已配置的能力。"}], details:undefined};
   },
  });
 };
}
