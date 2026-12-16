/** 敏感动作和 shared 的硬保护共用按窗口、快照、完整句柄索引的观察结果。 */
import { computerElementLabel } from "@pi-assistant/shared";
import { unwrapStructured } from "./structured.ts";
import { SENSITIVE_WORDS } from "./words.ts";
import { asObj } from "./quick-steps.ts";

const LIMIT = 50_000;
export function observationIndex(text: string, raw: unknown, input: Record<string, unknown> = {}) {
	const sc = unwrapStructured(raw) ?? {};
	const plain = text.slice(0, LIMIT);
	const window = asObj(sc.window) ?? {};
	const target = asObj(input.target) ?? {};
	const identity: Record<string, string> = {};
	for (const key of ["pid", "window_id", "display_id", "target_id", "tab_id", "session"]) {
		const val = sc[key] ?? window[key] ?? input[key] ?? target[key];
		if (typeof val === "string" || typeof val === "number") identity[key] = String(val).slice(0, 256);
	}
	const rows = new Map<string, string>();
	let left = LIMIT - 2048;
	const snapshot = typeof sc.snapshot_id === "string" ? sc.snapshot_id : "";
	const add = (id: unknown, name: string) => {
		if (typeof id !== "string" && typeof id !== "number") return;
		const token = snapshot && /^\d+$/.test(String(id)) ? snapshot + ":" + id : String(id);
		const label = name.replace(/[\r\n]+/g, " ").trim();
		if (!token || /[\[\]\r\n]/.test(token) || token.length > 256) return;
		if (!label || label.length > 1024) {
			if (!rows.has(token) && left >= token.length + 4) {
				left -= token.length + 4;
				rows.set(token, ""); // 新快照里的无名按钮不能沿用旧标签
			}
			return;
		}
		const prior = rows.get(token);
		if (prior === label || prior?.split(" | ").includes(label)) return;
		const merged = prior ? prior + " | " + label : label;
		if (left < token.length + label.length + 4 || merged.length > 2048) {
			rows.set(token, ""); // 冲突的长标签无法完整核验，按未知处理
			return;
		}
		left -= token.length + label.length + 4;
		rows.set(token, merged);
	};
	let budget = 2000;
	function visit(value: unknown, depth: number, ref?: string) {
		if (left <= 0 || depth > 7 || --budget < 0) return;
		if (Array.isArray(value)) {
			for (const item of value) { if (budget <= 0) break; visit(item, depth + 1); }
			return;
		}
		const obj = asObj(value);
		if (!obj) { if (ref && typeof value === "string") add(ref, value); return; }
		const token = obj.element_token ?? obj.ref ?? obj.token ?? obj.index ??
			(typeof obj.id === "string" && /^[ps][\w-]+:\d+$/.test(obj.id) ? obj.id : ref);
		const label = [obj.name, obj.label, obj.title, obj.text, obj.description, obj.aria_label, obj.accessible_name]
			.filter((v) => typeof v === "string" && v.trim());
		add(token, label.length ? [obj.role, ...new Set(label)].filter(Boolean).join(" ") : "");
		for (const [k, v] of Object.entries(obj)) {
			if (budget <= 0) break;
			const isHandle = /^(?:[ps][\w-]+:|e)?\d+$/.test(k);
			if (isHandle || (v && typeof v === "object")) visit(v, depth + 1, isHandle ? k : undefined);
		}
	}
	visit(sc, 0);
	if (/^\s*[\[{]/.test(plain)) {
		try { visit(JSON.parse(plain), 0); } catch { /* 兼容普通文本树 */ }
	}
	for (const source of [sc.tree_markdown, sc.outline, plain]) {
		if (typeof source !== "string") continue;
		for (const row of source.slice(0, LIMIT).split("\n")) {
			const m = row.match(/^\s*(?:[-*]\s*)?\[([^\]]+)\]\s*(.+)$/);
			if (m) add(m[1], m[2]);
			if (!m || /^\d+$/.test(m[1])) {
				const token = /\b([ps][\w-]+:\d+)\b/.exec(row)?.[1];
				if (token) add(token, row.replace(token, "").replace(/^\s*[-*]\s*/, ""));
			}
		}
	}
	return ["@target " + JSON.stringify(identity), ...[...rows].map(([k, v]) => "[" + k + "] " + v)].join("\n").slice(0, LIMIT);
}

const SENSITIVE_KEYS = /^(enter|return|kp_enter|delete|del|backspace)$/i;
/**
 * 是否“敏感动作”（sensitive 审批策略下仍需批准）：结束应用；回车/删除键（常用于发送、删除）；
 * 点击的元素名字或窗口内容里带发送/付款/删除等字样；输入框填写带这些字样的不算（只是打字）。
 * recent = 最近几次观察工具（读取窗口/可访问性树）的输出，用于按元素编号找到元素名字。启发式，宁严勿松。
 */
export function isSensitiveAction(tool: string, input: Record<string, unknown>, recent: string[] = []): boolean {
	if (tool === "kill_app" || tool === "browser_download") return true;
	if (tool === "browser_dialog") return String(input.action ?? "") === "accept";
	if (tool === "press_key") return SENSITIVE_KEYS.test(String(input.key ?? input.keys ?? ""));
	if (tool === "hotkey") {
		const keys = (Array.isArray(input.keys) ? input.keys : [input.key ?? input.keys]).map(String);
		return keys.some((k) => SENSITIVE_KEYS.test(k));
	}
	// 带换行的输入在聊天软件里等于按回车发送
	if (tool === "type_text") return /[\n\r]/.test(String(input.text ?? ""));
	if (tool === "invoke_menu") return SENSITIVE_WORDS.test(JSON.stringify(input.path ?? input.menu ?? input));
	if (/^(click|double_click|right_click|browser_click|browser_pointer)$/.test(tool)) {
		const label = [input.label, input.name, input.title, input.description].filter(Boolean).join(" ");
		if (SENSITIVE_WORDS.test(label)) return true;
		if (input.element_token != null && input.ref != null && input.element_token !== input.ref) return true;
		if (input.element_token != null || input.ref != null || input.element != null || input.element_index != null) {
			const observed = computerElementLabel(input, recent);
			return !observed || SENSITIVE_WORDS.test(observed);
		}
		return tool.startsWith("browser_");
	}
	return false;
}

