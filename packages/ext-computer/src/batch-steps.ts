/** Cua 工具分类与批量步骤归一；无执行副作用，展开后仍须逐步通过调用方的权限闸门。 */
import { asObj } from "./quick-steps.ts";

/** 不暴露给模型的工具：许可证风险、自我更新、改配置、重放、脚本和虚拟显示器。 */
export const HIDDEN_TOOLS = [
	"install_extension", "install_ffmpeg", "parse_visual_regions", "check_for_update", "set_config", "replay_trajectory",
	// 保留旧版本的会话工具；新版本 agent_display 能直接改变宿主显示器，也不提供。
	"escalate_session", "get_session_state", "agent_display", "page",
	// 脚本内部动作无法逐层套 guard / 敏感动作 / 文件限制；MCP env 同时关闭 run_script。
	"run_script", "run_actions",
	// 历史元数据已有自己的 computer_action_history，不再开第二份。
	"history_status", "history_query",
	// 0.76.3：不开放锁屏输入、跨会话读取、低级拆分事件及驱动/显示控制。
	"lock_input", "unlock_input", "locked_input", "set_locked_input", "set_input_lock", "lock_screen",
	"get_session", "list_sessions", "revoke_session", "set_permission_mode", "set_display", "create_display", "remove_display",
	"update", "self_update", "probe", "debug_window_info", "type_text_chars",
	"mouse_button_down", "mouse_button_up", "mouse_drag", "parallel_mouse_drag",
];
/** 助理电脑的网页走 Playwright；本机只看 / 限定档位也不提供 Cua 的 CDP 浏览器工具。 */
export const CUA_BROWSER_TOOLS = [
	"get_browser_state", "browser_prepare", "browser_navigate", "browser_click", "browser_type", "browser_pointer",
	"browser_download", "browser_set_input_files", "browser_dialog", "browser_select", "browser_motion_policy",
];
/** 会改变电脑状态的 Cua 工具（只看档位隐藏）。 */
export const INPUT_TOOLS = [
	"click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "drag", "move_cursor",
	"invoke_menu", "launch_app", "kill_app", "bring_to_front", ...CUA_BROWSER_TOOLS.filter((t) => t !== "get_browser_state"),
	"clipboard_write", "set_window_frame", "start_recording", "stop_recording", "set_agent_cursor_enabled",
	"set_agent_cursor_motion", "set_agent_cursor_theme", "set_agent_cursor_badge", "run_steps",
];
// 未审阅的新增工具不能因为有 get_ / list_ 前缀而被当成只读。
export const READ_ONLY = /^(get_(screen_size|desktop_state|cursor_position|accessibility_tree|window_state|config|guide|agent_cursor_state|recording_state|browser_state)|list_(apps|windows)|zoom|check_permissions|health_report|verify_state|screenshot)$/;
/** 批量里只有检查、没有动作的步骤（只读）。 */
export const STEP_CHECK = "__check__";
/** 不能证明安全的批量步骤，由调用方整批拦下。 */
export const STEP_UNKNOWN = "__unknown__";
export const isObserveTool = (t: string) => READ_ONLY.test(t) || t === "start_session" || t === "end_session" || t === STEP_CHECK;

/** 0.76.3 的锁屏输入还可以是动作参数；批量外层、内层和 target 都要查。 */
export function forbiddenOption(value: unknown, depth = 0): boolean {
	if (!value || typeof value !== "object") return false;
	if (depth > 20) return true;
	return Object.entries(value).some(([k, v]) =>
		(/^(locked_input|lock_input|lockedInput|lockInput)$/.test(k) && v !== false) ||
		((k === "delivery_mode" || k === "input_route") && v === "locked_input") || forbiddenOption(v, depth + 1));
}

const STEP_KEY_NAMES = /^(return|enter|tab|escape|esc|space|backspace|delete|up|down|left|right|home|end|pageup|pagedown|f([1-9]|1[0-2]))$/i;
const TOOL_ALIASES = new Map([
	["press", "press_key"], ["key", "press_key"], ["keypress", "press_key"], ["type", "type_text"],
	["set", "set_value"], ["hover", "move_cursor"], ["mouse_move", "move_cursor"], ["triple_click", "click"],
]);
const BATCH_TOOLS = new Set([...INPUT_TOOLS, ...HIDDEN_TOOLS]);
const STEP_META = new Set(["tool", "args", "wait_for", "expect", "timeout_ms"]);
const CHECK_KEYS = new Set(["role", "name", "text", "gone", "value", "value_contains", "enabled", "selected", "app", "window", "timeout_ms", "wait_for", "expect"]);

/**
 * 兼容 {tool,args}、0.48+ {tool,...args}、简写 {click:{…}} 和纯检查步骤。
 * 参数必须完整交给后续 guard / 敏感动作 / 文件限制；嵌套与平铺同时出现时不能猜驱动会用哪一份。
 * 未知或冲突步骤标为 STEP_UNKNOWN；嵌套批量递归展开，不在这里执行动作。
 */
export function expandComputerSteps(tool: string, input: Record<string, unknown>): { tool: string; input: Record<string, unknown> }[] {
	if (tool !== "run_steps") return [{ tool, input }];
	const out: { tool: string; input: Record<string, unknown> }[] = [];
	const steps = Array.isArray(input.steps) ? input.steps : [];
	if (!steps.length || steps.length > 64) return [{ tool: STEP_UNKNOWN, input }];
	for (const raw of steps) {
		const s = asObj(raw) ?? {};
		let name = typeof s.tool === "string" ? s.tool : "";
		let args: Record<string, unknown> | null = null;
		if (s.tool !== undefined) {
			const flat = Object.entries(s).filter(([k]) => !STEP_META.has(k));
			if (name && !(s.args !== undefined && flat.length)) args = s.args === undefined ? Object.fromEntries(flat) : asObj(s.args);
		} else {
			const keys = Object.keys(s);
			const toolKeys = keys.filter((k) => BATCH_TOOLS.has(k) || TOOL_ALIASES.has(k) || STEP_KEY_NAMES.test(k));
			if (toolKeys.length === 1) {
				name = toolKeys[0];
				if (keys.every((k) => k === name || k === "wait_for" || k === "expect" || k === "timeout_ms")) args = asObj(s[name]);
			} else if (!toolKeys.length && keys.length > 0 && keys.every((k) => CHECK_KEYS.has(k))) {
				out.push({ tool: STEP_CHECK, input: s });
				continue;
			}
		}
		if (!args) {
			out.push({ tool: STEP_UNKNOWN, input: s });
			continue;
		}
		// 先归一再检查：别名不能让回车、危险命令或隐藏工具绕过权限判断。
		if (STEP_KEY_NAMES.test(name)) {
			args = { ...args, key: name };
			name = "press_key";
		} else name = TOOL_ALIASES.get(name) ?? name;
		if (!BATCH_TOOLS.has(name) && !isObserveTool(name)) {
			out.push({ tool: STEP_UNKNOWN, input: s });
			continue;
		}
		out.push(...expandComputerSteps(name, args));
	}
	return out;
}
