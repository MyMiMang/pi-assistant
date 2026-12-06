/** 导入只解码身份提示，不将未验证 JWT 当作认证成功。错误绝不包含输入原文。 */
import { createHash } from "node:crypto";

type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
const str = (...values: unknown[]) => values.find(v => typeof v === "string" && v.trim()) as string | undefined;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export interface ImportedCodexAccount {
	accessToken: string;
	refreshToken?: string;
	idToken?: string;
	accountId?: string;
	userId?: string;
	email?: string;
	planType?: string;
	organizationId?: string;
	label?: string;
	expiresAt?: number;
	lastRefresh?: string;
	identityKey: string;
	hasRefreshToken: boolean;
}
export interface ImportEntry {
	index: number;
	name?: string;
	account?: ImportedCodexAccount;
	error?: string;
	warnings: string[];
	skipped?: boolean;
}
function payload(token?: string): Obj {
	if (!token) return {};
	try { return object(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))); }
	catch { return {}; }
}
function timestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
	if (typeof value === "string" && value.trim()) {
		const n = Number(value);
		if (Number.isFinite(n)) return timestamp(n);
		const date = Date.parse(value);
		if (Number.isFinite(date)) return date;
	}
	return undefined;
}
export function codexIdentityKey(a: Omit<ImportedCodexAccount, "identityKey" | "hasRefreshToken">): string {
	if (a.accountId) return `account:${a.accountId}${a.userId ? `:user:${a.userId}` : ""}`;
	if (a.email) return `email:${a.email.toLowerCase()}`;
	return `${a.refreshToken ? "refresh" : "access"}:${hash(a.refreshToken ?? a.accessToken)}`;
}
function accountFrom(value: unknown, warnings: string[], now: number): ImportedCodexAccount {
	const root = object(value);
	const tokens = Object.keys(object(root.tokens)).length ? object(root.tokens) : Object.keys(object(root.credentials)).length ? object(root.credentials) : root;
	const extra = object(root.extra);
	const accessToken = str(tokens.access_token, tokens.accessToken);
	if (!accessToken) throw new Error("未找到 access_token");
	const refreshToken = str(tokens.refresh_token, tokens.refreshToken);
	const idToken = str(tokens.id_token, tokens.idToken);
	const access = payload(accessToken), id = payload(idToken);
	const auth = { ...object(access["https://api.openai.com/auth"]), ...object(id["https://api.openai.com/auth"]) };
	const profile = { ...object(access["https://api.openai.com/profile"]), ...object(id["https://api.openai.com/profile"]) };
	const orgs = Array.isArray(auth.organizations) ? auth.organizations : [];
	const org = object(orgs.find(v => object(v).is_default === true) ?? orgs[0]);
	const expiresAt = timestamp(tokens.expired ?? tokens.expires_at ?? tokens.expiresAt ?? access.exp ?? id.exp);
	if (str(tokens.session_token, root.session_token)) warnings.push("session_token 已忽略，不能用作 refresh_token");
	if (!refreshToken) {
		if (expiresAt !== undefined && expiresAt <= now) throw new Error("凭据已过期且未包含 refresh_token");
		warnings.push("未包含 refresh_token，过期后无法自动续期");
	}
	const a = {
		accessToken, refreshToken, idToken, expiresAt,
		accountId: str(tokens.account_id, tokens.accountId, auth.chatgpt_account_id),
		userId: str(tokens.user_id, tokens.userId, auth.chatgpt_user_id),
		email: str(tokens.email, root.email, extra.email, id.email, access.email, profile.email),
		planType: str(tokens.plan_type, root.plan_type, extra.plan_type, auth.chatgpt_plan_type),
		organizationId: str(tokens.organization_id, org.id),
		label: str(root.name, root.label), lastRefresh: str(root.last_refresh, tokens.last_refresh),
	};
	return { ...a, identityKey: codexIdentityKey(a), hasRefreshToken: !!refreshToken };
}
/** 分割拼接 JSON，字符串内括号与转义不参与深度计数。 */
function documents(content: string): unknown[] {
	const text = content.trim();
	if (!text) return [];
	try { return [JSON.parse(text)]; } catch { /* 拼接 JSON / NDJSON / JWT */ }
	const result: unknown[] = [];
	let start = 0;
	while (start < text.length) {
		while (/\s/.test(text[start] ?? "") && start < text.length) start++;
		if (start >= text.length) break;
		if (text[start] !== "{" && text[start] !== "[") {
			let end = text.indexOf("\n", start);
			if (end < 0) end = text.length;
			const token = text.slice(start, end).trim();
			result.push(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? { access_token: token } : null);
			start = end + 1;
			continue;
		}
		let depth = 0, quoted = false, escaped = false, end = start;
		for (; end < text.length; end++) {
			const c = text[end];
			if (quoted) {
				if (escaped) escaped = false;
				else if (c === "\\") escaped = true;
				else if (c === '"') quoted = false;
			} else if (c === '"') quoted = true;
			else if (c === "{" || c === "[") depth++;
			else if ((c === "}" || c === "]") && --depth === 0) { end++; break; }
		}
		try { result.push(JSON.parse(text.slice(start, end))); } catch { result.push(null); }
		start = end;
	}
	return result;
}
export function parseCodexImports(input: { content?: string; contents?: Array<{ name?: string; content: string }> }, now = Date.now()): ImportEntry[] {
	const out: ImportEntry[] = [];
	const visit = (v: unknown, name?: string, filter = false) => {
		if (Array.isArray(v)) { for (const item of v) visit(item, name, filter); return; }
		const root = object(v);
		if (["sub2api-data", "sub2api-bundle"].includes(String(root.type))) {
			if (!Array.isArray(root.accounts)) { out.push({ index: out.length, name, warnings: [], error: "备份缺少 accounts 数组" }); return; }
			for (const item of root.accounts) visit(item, name, true);
			return;
		}
		const entry: ImportEntry = { index: out.length, name, warnings: [] };
		out.push(entry);
		if (filter && (!["openai", "codex"].includes(String(root.platform).toLowerCase()) || root.type !== "oauth")) { entry.skipped = true; return; }
		try { entry.account = accountFrom(v, entry.warnings, now); }
		catch (e) { entry.error = e instanceof Error ? e.message : "无法解析账号"; }
	};
	for (const file of [...(input.content !== undefined ? [{ content: input.content }] : []), ...(input.contents ?? [])]) {
		const parsed = documents(file.content);
		if (!parsed.length) visit(null, "name" in file ? file.name : undefined);
		for (const doc of parsed) visit(doc, "name" in file ? file.name : undefined);
	}
	return out;
}
