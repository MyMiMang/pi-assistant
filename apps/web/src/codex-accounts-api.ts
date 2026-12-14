/**
 * Codex 共用多账号库客户端 API 封装与纯格式化/校验辅助（对齐 packages/server/src/routes/codex-accounts.ts）：
 * - 全部经 api.ts 的同源 base() 请求，自动兼容桌面端远端接管代理 /peer/:id/api/...；
 * - 所有写操作显式传递 json（含空对象 {}）以确保携带 Content-Type: application/json，DELETE 不带 body；
 * - 全部请求带 cache: "no-store" 与 redirect: "error"，错误转为友好中文文案，绝不透传堆栈或凭据。
 */
import { ApiError, api, base } from "./api";
import type { ProviderQuotaSnapshot } from "./types";

export const CODEX_ACCOUNTS_PATH = "/api/codex-accounts";
export const CODEX_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const CODEX_IMPORT_MAX_FILES = 100;

export type CodexAccountSource = "synced" | "imported" | "oauth";
export type CodexAccountStatus = "ready" | "cooldown" | "invalid";

export interface CodexAccountPublic {
	id: string;
	label: string;
	email?: string;
	accountId?: string;
	userId?: string;
	planType?: string;
	organizationId?: string;
	source: CodexAccountSource;
	hasRefreshToken: boolean;
	hasIdToken?: boolean;
	expiresAt?: number;
	addedAt: number;
	updatedAt: number;
	lastUsedAt?: number;
	status: CodexAccountStatus;
	cooldownUntil?: number;
	cooldownReason?: string;
	lastError?: string;
	active: boolean;
	quota?: ProviderQuotaSnapshot;
}

export interface CodexAccountsSnapshot {
	available: boolean;
	activeId: string | null;
	autoFailoverOnRateLimit: boolean;
	cliInstalled: boolean;
	cliLoggedIn: boolean;
	accounts: CodexAccountPublic[];
}

export interface CodexImportFile {
	name?: string;
	content: string;
}

export interface CodexImportRequest {
	content?: string;
	contents?: CodexImportFile[];
	activateIfEmpty?: boolean;
}

export interface CodexImportItem {
	index: number;
	name?: string;
	email?: string;
	action: "created" | "updated" | "skipped" | "failed";
	accountId?: string;
	message?: string;
}

export interface CodexImportNotice {
	index: number;
	name?: string;
	message: string;
}

export interface CodexImportResult {
	total: number;
	created: number;
	updated: number;
	skipped: number;
	failed: number;
	activeId: string | null;
	items: CodexImportItem[];
	warnings: CodexImportNotice[];
	errors: CodexImportNotice[];
}

export interface CodexLoginStatus {
	done: boolean;
	ok: boolean;
	error?: string;
	events: any[];
	account?: CodexAccountPublic;
}

export type CodexAccountOperation =
	| "load"
	| "import"
	| "switch"
	| "rename"
	| "clearCooldown"
	| "remove"
	| "refresh"
	| "settings"
	| "loginStart"
	| "loginAnswer"
	| "loginCancel";

export const CODEX_SOURCE_LABEL: Record<CodexAccountSource, string> = {
	oauth: "在线登录",
	imported: "JSON 导入",
	synced: "已同步",
};

const PLAN_LABELS: Record<string, string> = {
	plus: "Plus",
	pro: "Pro",
	team: "Team",
	free: "Free",
	go: "Go",
	business: "Business",
	enterprise: "Enterprise",
	edu: "Edu",
	prolite: "Pro Lite",
	pro_lite: "Pro Lite",
	self_serve_business: "Business",
	self_serve_business_prolite: "Business Pro Lite",
	business_prolite: "Business Pro Lite",
};

const ERROR_CODE_TEXT: Record<string, string> = {
	local_only: "仅本机或管理员设备可管理 Codex 账号。",
	codex_accounts_unavailable: "当前环境暂不支持 Codex 多账号库（加密凭据存储不可用）。",
	invalid_input: "提交的格式或参数不正确，请检查后重试。",
	payload_too_large: "导入内容超过 2 MB 上限，请分批导入。",
	codex_account_operation_failed: "Codex 账号操作未能完成，请稍后重试。",
	login_not_found: "登录流程已结束或已失效，请重新点击添加账号。",
	cancelled: "操作已取消。",
};

const OPERATION_FALLBACK: Record<CodexAccountOperation, string> = {
	load: "读取 Codex 账号列表失败，请稍后重试。",
	import: "导入失败，请核对 JSON 格式或文件大小后重试。",
	switch: "切换账号失败，请稍后重试。",
	rename: "重命名失败，请稍后重试。",
	clearCooldown: "解除冷却失败，请稍后重试。",
	remove: "移除账号失败，请稍后重试。",
	refresh: "续期校验失败，请检查网络或重新登录。",
	settings: "保存自动切号设置失败，请稍后重试。",
	loginStart: "未能发起在线登录，请稍后重试。",
	loginAnswer: "提交登录验证失败，请重试。",
	loginCancel: "取消登录失败，请稍后重试。",
};

export const codexAccountsPath = (suffix = "") => `${CODEX_ACCOUNTS_PATH}${suffix}`;
export const codexAccountsRequestUrl = (suffix = "") => `${base()}${codexAccountsPath(suffix)}`;

function isSafeChineseMessage(message: string): boolean {
	if (!message || message.length > 120) return false;
	if (/^error:|^(?:type|syntax|reference)error\b|[\r\n<>]|at\s+\S+\s*\(|https?:\/\/|eyJ[A-Za-z0-9_-]{8,}|Bearer\s+|sk-[A-Za-z0-9_-]{8,}/i.test(message)) return false;
	return /[\u4e00-\u9fa5]/.test(message);
}

export function friendlyCodexAccountError(error: unknown, op: CodexAccountOperation = "load"): string {
	if (error instanceof ApiError) {
		const mapped = ERROR_CODE_TEXT[error.message];
		if (mapped) return mapped;
		if (error.status === 413) return ERROR_CODE_TEXT.payload_too_large;
		if (error.status === 503) return ERROR_CODE_TEXT.codex_accounts_unavailable;
		if (error.status === 403) return ERROR_CODE_TEXT.local_only;
		if (isSafeChineseMessage(error.message)) return error.message;
		return OPERATION_FALLBACK[op];
	}
	if (error instanceof DOMException && error.name === "AbortError") {
		return "目标电脑已切换或请求已取消。";
	}
	if (error instanceof TypeError) {
		return "无法连接 Pi 服务，请检查服务是否正常运行。";
	}
	if (error instanceof Error && isSafeChineseMessage(error.message)) {
		return error.message;
	}
	return OPERATION_FALLBACK[op];
}

export function formatCodexPlan(planType?: string): string {
	const raw = planType?.trim();
	if (!raw) return "";
	const lower = raw.toLowerCase();
	if (PLAN_LABELS[lower]) return PLAN_LABELS[lower];
	if (!raw.includes("_")) return raw;
	const stripped = lower.replace(/^self_serve_/, "");
	if (PLAN_LABELS[stripped]) return PLAN_LABELS[stripped];
	const parts = stripped
		.split("_")
		.filter(Boolean)
		.map((seg) => (seg === "prolite" ? "Pro Lite" : (PLAN_LABELS[seg] ?? `${seg[0].toUpperCase()}${seg.slice(1)}`)));
	return parts.length ? parts.join(" ") : raw;
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export function formatCodexCooldownUntil(ts?: number, now = Date.now()): string {
	if (ts == null || !Number.isFinite(ts) || ts <= 0) return "";
	const target = new Date(ts);
	if (Number.isNaN(target.getTime())) return "";
	const hm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
	const cur = new Date(now);
	if (
		target.getFullYear() === cur.getFullYear() &&
		target.getMonth() === cur.getMonth() &&
		target.getDate() === cur.getDate()
	) {
		return hm;
	}
	return `${target.getMonth() + 1}月${target.getDate()}日 ${hm}`;
}

export function validateCodexImportPayload(req: CodexImportRequest):
	| { ok: true; payload: CodexImportRequest; bytes: number }
	| { ok: false; error: string } {
	const files = (req.contents ?? []).filter((f) => typeof f.content === "string");
	if (files.length > CODEX_IMPORT_MAX_FILES) {
		return { ok: false, error: `一次最多只能导入 ${CODEX_IMPORT_MAX_FILES} 个文件，请分批导入。` };
	}
	const content = typeof req.content === "string" && req.content.trim() ? req.content : undefined;
	if (content === undefined && files.length === 0) {
		return { ok: false, error: "请选择 JSON 文件或粘贴至少一条账号内容。" };
	}
	const payload: CodexImportRequest = {
		...(content !== undefined ? { content } : {}),
		...(files.length > 0 ? { contents: files.map((f) => ({ ...(f.name ? { name: f.name.slice(0, 255) } : {}), content: f.content })) } : {}),
		...(req.activateIfEmpty !== undefined ? { activateIfEmpty: req.activateIfEmpty } : {}),
	};
	const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
	if (bytes > CODEX_IMPORT_MAX_BYTES) {
		return { ok: false, error: "导入内容超过 2 MB 上限，请减少文件数量或分批导入。" };
	}
	return { ok: true, payload, bytes };
}

/** 合并 WS login.event 与 GET /login/:flowId 轮询事件，保证不丢事件且保留本地 answered 标记。 */
export function mergeCodexLoginEvents(wsEvents: readonly any[] = [], pollEvents: readonly any[] = []): any[] {
	const baseEvents = pollEvents.length >= wsEvents.length ? [...pollEvents] : [...wsEvents];
	const answeredIds = new Set<string>();
	for (const ev of [...wsEvents, ...pollEvents]) {
		if (ev?.kind === "answered" && typeof ev.promptId === "string") answeredIds.add(ev.promptId);
	}
	for (const promptId of answeredIds) {
		if (!baseEvents.some((ev) => ev?.kind === "answered" && ev.promptId === promptId)) {
			baseEvents.push({ kind: "answered", promptId });
		}
	}
	return baseEvents;
}

const getOpts = (signal?: AbortSignal): RequestInit => ({ method: "GET", signal, cache: "no-store", redirect: "error" });
const writeOpts = (method: "POST" | "PUT" | "PATCH", json: unknown = {}, signal?: AbortSignal) => ({
	method,
	json,
	signal,
	cache: "no-store" as RequestCache,
	redirect: "error" as RequestRedirect,
});

export function fetchCodexAccounts(signal?: AbortSignal): Promise<CodexAccountsSnapshot> {
	return api<CodexAccountsSnapshot>(codexAccountsPath(), getOpts(signal));
}

export function importCodexAccounts(req: CodexImportRequest): Promise<CodexImportResult> {
	return api<CodexImportResult>(codexAccountsPath("/import"), writeOpts("POST", req));
}

export function switchCodexAccount(id: string): Promise<{ ok: true; activeId: string | null; account: CodexAccountPublic }> {
	return api(codexAccountsPath("/switch"), writeOpts("POST", { id }));
}

export function renameCodexAccount(id: string, label: string): Promise<{ ok: true; account: CodexAccountPublic }> {
	return api(codexAccountsPath(`/${encodeURIComponent(id)}`), writeOpts("PATCH", { label }));
}

export function clearCodexAccountCooldown(id: string): Promise<{ ok: true; account: CodexAccountPublic }> {
	return api(codexAccountsPath(`/${encodeURIComponent(id)}`), writeOpts("PATCH", { clearCooldown: true }));
}

export function deleteCodexAccount(id: string): Promise<{ ok: true; activeId: string | null }> {
	return api(codexAccountsPath(`/${encodeURIComponent(id)}`), { method: "DELETE", cache: "no-store", redirect: "error" });
}

export function setCodexAutoFailover(autoFailoverOnRateLimit: boolean): Promise<{ ok: true; autoFailoverOnRateLimit: boolean }> {
	return api(codexAccountsPath("/settings"), writeOpts("PUT", { autoFailoverOnRateLimit }));
}

export function refreshCodexAccount(id: string, signal?: AbortSignal): Promise<{ ok: true; account: CodexAccountPublic }> {
	return api(codexAccountsPath(`/${encodeURIComponent(id)}/refresh`), writeOpts("POST", {}, signal));
}

export function startCodexLogin(): Promise<{ flowId: string }> {
	return api(codexAccountsPath("/login/start"), writeOpts("POST", {}));
}

export function getCodexLoginStatus(flowId: string, signal?: AbortSignal): Promise<CodexLoginStatus> {
	return api<CodexLoginStatus>(codexAccountsPath(`/login/${encodeURIComponent(flowId)}`), getOpts(signal));
}

export function answerCodexLogin(flowId: string, promptId: string, value: string): Promise<{ ok: boolean }> {
	return api(codexAccountsPath(`/login/${encodeURIComponent(flowId)}`), writeOpts("POST", { promptId, value }));
}

export function cancelCodexLogin(flowId: string): Promise<{ ok: boolean }> {
	return api(codexAccountsPath(`/login/${encodeURIComponent(flowId)}`), { method: "DELETE", cache: "no-store", redirect: "error" });
}
