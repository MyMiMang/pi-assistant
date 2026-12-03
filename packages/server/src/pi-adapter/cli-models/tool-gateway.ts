import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { Tool } from "../../cli-agents/tool-bridge.ts";
import { toolPackOf } from "../tool-packs.ts";

export const GATEWAY_TOOL = "run_pack_tool";
export const isDeferredExposure = (exposure?: string): boolean => exposure === "deferred" || exposure === "codemode";
export const collectDeferredTools = (tools: readonly { name: string; exposure?: string }[]): ReadonlySet<string> =>
 new Set(tools.filter(t => t.name !== "computer_open" && isDeferredExposure(t.exposure)).map(t => t.name));
export const gatewayTarget = (name: string, deferred?: ReadonlySet<string>) => name !== "computer_open" && (!!toolPackOf(name) || !!deferred?.has(name));
export function projectCliTools(tools: Tool[], deferred?: ReadonlySet<string>): Tool[] {
 return [...tools.filter(t => !gatewayTarget(t.name, deferred) && t.name !== GATEWAY_TOOL), {
  name: GATEWAY_TOOL,
  description: "通过 activate_tools 或 tool_search 启用的能力包与延迟工具统一由此调用。先启用并查看参数说明；本工具不授予权限，目标工具照常审批。",
  inputSchema: { type: "object", properties: { tool: { type: "string", description: "已启用的能力包工具名" }, arguments: { type: "object", additionalProperties: true } }, required: ["tool"] },
 }];
}
const plainObject = (value: unknown): value is Record<string, unknown> => {
 if (!value || typeof value !== "object" || Array.isArray(value)) return false;
 const proto = Object.getPrototypeOf(value);
 return proto === Object.prototype || proto === null;
};
export type GatewayResolution = { name: string; arguments: Record<string, unknown> } | { error: string };
export type GatewayResolver = (args: unknown, active: ReadonlySet<string>, deferred?: ReadonlySet<string>) => GatewayResolution;
/** No execution, authorization or schema coercion here: successful calls go to the SDK. */
export const resolveGatewayCall: GatewayResolver = (args, active, deferred) => {
 if (!plainObject(args) || typeof args.tool !== "string" || !args.tool.trim()) return { error: "run_pack_tool 参数无效：tool 必须为非空工具名。" };
 const name = args.tool;
 if (!gatewayTarget(name, deferred)) return { error: `工具 ${name.slice(0, 160)} 不是合法能力包目标，请直接调用核心工具。` };
 if (!active.has(name)) return { error: toolPackOf(name)
  ? `工具 ${name.slice(0, 160)} 所属能力包 ${toolPackOf(name)} 当前未启用或不可用，请先调用 activate_tools 启用后再试。`
  : `工具 ${name.slice(0, 160)} 当前未启用或不可用，请先调用 activate_tools 或 tool_search 启用后再试。` };
 if (args.arguments != null && !plainObject(args.arguments)) return { error: "run_pack_tool 参数无效：arguments 必须是对象。" };
 return { name, arguments: args.arguments == null ? {} : args.arguments as Record<string, unknown> };
};
export function gatewayErrorResult(id: string, error: string): ToolResultMessage {
 return { role: "toolResult", toolCallId: id, toolName: GATEWAY_TOOL, content: [{ type: "text", text: error }], isError: true, timestamp: Date.now() };
}
