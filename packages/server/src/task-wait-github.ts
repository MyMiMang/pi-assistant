/** GitHub Actions 固定端点检查与可读错误，不依赖等待调度。 */
export interface GithubRunRef { repo: string; runId?: number; branch?: string }
export interface ProviderState {
	state: "pending" | "completed" | "unknown";
	conclusion?: string | null;
	title?: string;
	url?: string;
	detail?: string;
}
export type WaitProviderRunner = (ref: GithubRunRef) => Promise<ProviderState>;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const isSafeRepo = (s: string) => REPO_RE.test(s);
const isSafeRunId = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 1e15;
const isSafeBranch = (s: string) => /^[A-Za-z0-9_.\/-]{1,120}$/.test(s);

function ghHeaders(): Record<string, string> {
	const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
	return { Accept: "application/vnd.github+json", "User-Agent": "pi-assistant", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
interface GhRun { status?: string; conclusion?: string | null; display_title?: string; html_url?: string; head_branch?: string }
const mapRun = (r: GhRun): ProviderState => ({ state: r.status === "completed" ? "completed" : "pending", conclusion: r.conclusion ?? null, title: r.display_title, url: r.html_url, detail: r.head_branch ? `分支 ${r.head_branch}` : undefined });

const bodyMessage = (s: string): string => {
	try {
		const m = (JSON.parse(s) as { message?: string }).message;
		if (m) return m.slice(0, 200);
	} catch {
		// 不是 JSON 就当纯文本
	}
	return s ? s.slice(0, 200) : "";
};
/** 把 GitHub 的限流 / 认证失败翻译成用户能看懂的提示；绝不回显 token。 */
function githubError(status: number, remaining: string | null, reset: string | null, body: string): Error {
	const hint = bodyMessage(body);
	const resetAt = reset && /^\d+$/.test(reset) ? new Date(Number(reset) * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : null;
	if (status === 401) return new Error(`GitHub 认证失败（token 无效或已过期）${hint ? `：${hint}` : ""}。请检查 GITHUB_TOKEN/GH_TOKEN。`);
	if (status === 429 || (status === 403 && remaining === "0")) return new Error(`GitHub 接口限流（${remaining === "0" ? "配额已用完" : "请求过多"}${resetAt ? `，约 ${resetAt} 重置` : ""}）；匿名访问公开仓库只有每小时 60 次，配 GITHUB_TOKEN/GH_TOKEN 可提高限额。`);
	if (status === 403) return new Error(`GitHub 拒绝访问（403）${hint ? `：${hint}` : ""}；私有仓库需要有效 token，或该 token 没有 actions:read 权限。`);
	return new Error(`GitHub API ${status}${hint ? `：${hint}` : ""}`);
}

/**
 * 内置的 GitHub Actions run 检查：只请求**固定**的 api.github.com 端点，owner/repo、run id、分支先校验；
 * 不执行任何用户提供的命令 / eval 回调。公开仓库免登录；私有仓库用**进程已有的** GITHUB_TOKEN / GH_TOKEN（只读）。
 * 不读取凭据文件、不打印 token；限流 / 认证失败会给出明确提示，交由等待的 `last_error` 记录，不会静默。
 */
export async function runGithubRun(ref: GithubRunRef): Promise<ProviderState> {
	if (!isSafeRepo(ref.repo)) throw new Error("仓库格式应为 owner/repo");
	if (ref.runId !== undefined && !isSafeRunId(ref.runId)) throw new Error("run_id 应为正整数");
	if (ref.branch !== undefined && !isSafeBranch(ref.branch)) throw new Error("分支名包含不允许的字符");
	const url = ref.runId !== undefined
		? `https://api.github.com/repos/${ref.repo}/actions/runs/${ref.runId}`
		: `https://api.github.com/repos/${ref.repo}/actions/runs?per_page=1${ref.branch ? `&branch=${encodeURIComponent(ref.branch)}` : ""}`;
	const res = await fetch(url, { headers: ghHeaders(), signal: AbortSignal.timeout(15_000) });
	if (!res.ok) throw githubError(res.status, res.headers.get("x-ratelimit-remaining"), res.headers.get("x-ratelimit-reset"), await res.text().catch(() => ""));
	const data = (await res.json()) as GhRun & { workflow_runs?: GhRun[] };
	const r = ref.runId !== undefined ? data : data.workflow_runs?.[0];
	if (!r) return { state: "unknown", detail: "没有找到对应的 workflow run" };
	return mapRun(r);
}

