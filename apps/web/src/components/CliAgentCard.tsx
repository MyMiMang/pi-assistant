/**
 * 设置 › 模型服务里的「本机命令行模型」卡片（Claude Code / Codex / Antigravity / OpenCode 共用；方案 docs/design/cli-models.md §4.5、§5.2、§5b，docs/design/acp-cli-models.md）。
 * 全部渠道使用 Pi 私有安装，提供安装、官方登录、取消和手动更新。
 * 检测到可用后服务端就地注册模型渠道（不用重启），模型出现在所有模型选择里。
 * 原生工具从 shared 的 NATIVE_ACP_AGENTS 生成卡片，服务端接口按渠道名对应。
 */
import { NATIVE_ACP_AGENTS, type NativeCliStatus, type NativeProviderId } from "@pi-assistant/shared";
import { CheckCircle2, Download, LogIn, Plus, RefreshCw, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { agyQuotaUnsupportedMessage, isLocalAgyPage, isOfficialUnsupportedReason, sanitizeAntigravityText, useAgyQuota } from "./AgyQuotaPanel";
import { AgyAccountsSection } from "./AgyAccountsSection";
import { AgyEgressSection } from "./AgyEgressSection";
import { ClaudeEgressSection } from "./ClaudeEgressSection";
import { CliModelLimitsSection } from "./CliModelLimitsSection";
import { CodexAccountsSection } from "./CodexAccountsSection";
import { ProviderQuotaSection, deleteCachedProviderQuota } from "./ProviderQuotaSection";
import { Badge, Button, Fold, Help, Input } from "./ui";

export interface AgyCliAccountSummary {
	profileId?: string | null;
	label?: string | null;
}

export interface AgyCliProxySummary {
	enabled?: boolean;
	ready?: boolean;
	reason?: string | null;
}

export interface AgyCliQuotaSummary {
	available?: boolean;
	reason?: string | null;
}

export interface AgyCliLegacySummary {
	rtImport?: string | null;
}

export interface CliInfo extends NativeCliStatus {
	statusPending?: boolean;
	previousLoggedIn?: boolean;
	/** Codex：`~/.codex/AGENTS.md` 存在（只检查文件在不在） */
	globalAgentsMd?: boolean;
	/** Antigravity 官方登录与能力状态契约 */
	authMode?: string | null;
	needsLogin?: boolean;
	reason?: string | null;
	reasonMessage?: string | null;
	account?: AgyCliAccountSummary | null;
	proxy?: AgyCliProxySummary | null;
	quota?: AgyCliQuotaSummary | null;
	legacy?: AgyCliLegacySummary | null;
}

/** `opencode-cli`：不叫 `opencode`，Pi 自带一个同名的 OpenCode Zen 密钥渠道 */
type BrainKind = "claude-code" | "codex" | "antigravity" | "opencode-cli";
export type CliKind = BrainKind | NativeProviderId;
/** 模型服务页里要显示的编程工具渠道，也从普通服务列表里去掉。 */
export const BRAIN_KINDS: BrainKind[] = ["claude-code", "codex", "antigravity", "opencode-cli"];
export const CLI_KINDS: CliKind[] = [...BRAIN_KINDS, ...NATIVE_ACP_AGENTS.map((agent) => agent.provider)];

/** 每家的文案：命令名、登录命令、一句话说明、「?」说明、已注册后显示的模型 */
const NATIVE_HELP = <>工具会在助理工作文件夹内使用自己的读写文件和执行命令能力，也能调用 Pi 工具。部分读取不会逐项请求批准；工具实际发来的批准请求按助理的权限档位处理，完全权限直接允许一次，其他档位由你逐项批准。配置目录独立，但 Mac 钥匙串中的登录可能共用。工具使用自身能力执行时，你的插话会在这轮结束后送达。</>;

interface CardCopy { title: string; command: string; login: string; tone: string; summary: string; models: string; help: ReactNode; loginOptional?: string }
const BRAIN_CARDS: Record<BrainKind, CardCopy> = {
	"claude-code": {
		title: "Claude Code",
		command: "claude",
		login: "claude auth login",
		tone: "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
		summary: "用 Claude Code 当模型，工具由 Pi 执行；Pi 单独装一份，和你电脑上的设置、登录完全分开。",
		models: "模型：/model 里的别名 + 内置的更多版本（Opus 4.8、Sonnet 5.5 等）+ 你自定义的",
		help: <>设置、规则与历史存放在 Pi 专用目录，不读取你自己的 Claude Code 配置。Mac 钥匙串是否共用尚未实测；公司强制设置不在隔离范围内。<br />Claude Code 的会话记录保存在 Pi 专用目录。<br />用量只显示 token 数，不显示钱（费用走你的 Claude 订阅或账户）。</>,
	},
	codex: {
		title: "Codex",
		command: "codex",
		login: "codex login",
		tone: "bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
		summary: "用 Codex（ChatGPT 账号）当模型，工具由 Pi 执行；Pi 单独装一份，和你电脑上的设置、登录完全分开。",
		models: "模型：Codex · GPT 系列（以 Codex 自己的列表为准）",
		help: <>只当「大脑」用：Codex 自带的执行命令、改文件、联网搜索、插件和你配置的 MCP 都会被关掉，工具全部由 Pi 助理执行并走审批。<br />Codex 的配置、规则、登录与历史使用 Pi 专用目录；Mac 钥匙串是否共用尚未实测，公司强制设置不在隔离范围内。<br />用量只显示 token 数，不显示钱（费用走你的 ChatGPT 订阅或账户）。</>,
	},
	antigravity: {
		title: "Antigravity",
		command: "agy",
		login: "agy",
		tone: "bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300",
		summary: "通过官方 Antigravity（ACP）使用模型与工具，同时可使用 Pi 助理工具；官方 Google 登录与多账号档案均保存在 Pi 私有目录中。",
		models: "模型：Antigravity · 以 agy 自己的列表为准（Gemini 在部分地区不可用）",
		help: <>通过官方 Antigravity 程序（ACP）连接：支持显示思考过程，可在助理工作文件夹内使用官方自带工具与 Pi 工具（权限仍按助理档位审批）；你在它干活时插的话，会等当前步骤或下一个工具边界送达。<br />安装时从 Google 下载专有软件，不随 App 分发，由你手动更新；Gemini 模型在部分地区不可用，可选 Claude 或其他可用模型。<br />账号档案、配置和对话历史均存放在 Pi 专用目录，支持多账号备注与切换，不动你电脑上单独打开的 Antigravity；额度通过官方命令只读查询，用量只显示 token 数，不显示钱。</>,
	},
	"opencode-cli": {
		title: "OpenCode",
		command: "opencode",
		login: "opencode auth login",
		tone: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
		summary: "用 OpenCode 当模型，带免费模型，工具由 Pi 执行；Pi 单独装一份，和你电脑上的设置、登录完全分开。",
		models: "模型：以 OpenCode 自己的列表为准，名字里标明来源",
		loginOptional: "没登录也能用它的免费模型。",
		help: <>只当「大脑」用：OpenCode 自带的读写文件、执行命令、联网等工具都会被关掉，工具全部由 Pi 助理执行并走审批。<br />名字里的「OpenCode Zen 按量」会扣你的 Zen 余额，「OpenCode Go」用你的 Go 套餐，「免费」不花钱；你自己用 opencode auth login 登录的模型服务显示它自己的名字。<br />配置、规则、登录和对话历史使用 Pi 专用目录。Mac 钥匙串是否共用尚未实测，公司强制设置不在隔离范围内。<br />你在它干活时插的话，会等它用完下一个工具后才看到。用量只显示 token 数（最后一次调用的），不显示钱。</>,
	},
};

const KINDS = {
	...BRAIN_CARDS,
	...Object.fromEntries(NATIVE_ACP_AGENTS.map((agent) => [agent.provider, {
		title: agent.name, command: "", login: "", tone: "bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
		summary: `${agent.summary.replace(/[。；;\s]+$/, "")}；Pi 单独装一份，和你电脑上的设置、登录完全分开。`,
		models: "模型：以工具自己提供的列表为准",
		help: <>{NATIVE_HELP}{agent.limitations.map((limitation) => <p key={limitation} className="mt-1.5">{limitation}</p>)}</>,
	}])),
} as Record<CliKind, CardCopy>;
type StatusReport = (kind: CliKind, info: CliInfo) => void;

const ACTIONABLE_CLI_ERROR_RE = /官方登录命令未完成|安装不完整|缺少.*组件|运行\s*.*\s*失败|检测登录状态失败|proxy|egress|network|timeout|代理|网络|隔离出口/i;
const BENIGN_NOT_LOGGED_IN_RE = /(?:^(?:请先登录|尚未登录|需要登录|未登录|旧版登录已停用)(?:$|[\s，,。！!：:])|\b(?:not (?:logged|signed) in|authentication required|login required)\b)/i;
const SELF_DESCRIBED_INSTALL_ERR_RE = /^(?:v\d|安装|运行)/;

/** 仅在「已装但未登录」且报错仅为纯登录提示时隐藏，真实动作/安装/网络故障一律展示。 */
export function shouldShowCliError(info: CliInfo | null | undefined, acpRequired: boolean): boolean {
	const msg = info?.error?.trim();
	if (!msg || !info) return false;
	if (!info.installed || info.loggedIn || info.loginUnverified || acpRequired) return true;
	if (ACTIONABLE_CLI_ERROR_RE.test(msg)) return true;
	return !BENIGN_NOT_LOGGED_IN_RE.test(msg);
}

/** 规范化错误文案：未装场景若已带版本号或动作主语（如 `v0.177.1 ...`、`安装...`、`运行...`），不再重复拼 `安装失败：`。 */
export function formatCliErrorText(info: CliInfo, isAgy: boolean): string {
	const msg = isAgy ? sanitizeAntigravityText(info.error) : (info.error ?? "").trim();
	if (info.installed) return msg || "检测异常，请稍后重试。";
	if (!msg) return "安装失败：请重试安装";
	return SELF_DESCRIBED_INSTALL_ERR_RE.test(msg) ? msg : `安装失败：${msg}`;
}

export function CliAgentCard({ kind, onChanged, onStatus }: { kind: CliKind; onChanged?: () => void; onStatus?: StatusReport }) {
	const k = KINDS[kind];
	const [info, setInfo] = useState<CliInfo | null>(null);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const [codexQuotaNonce, setCodexQuotaNonce] = useState(0);
	const [agyRecheckNonce, setAgyRecheckNonce] = useState(0);
	const [officialLoginHint, setOfficialLoginHint] = useState(false);
	const changed = useRef(onChanged);
	const previous = useRef<CliInfo | null>(null);
	changed.current = onChanged;
	useEffect(() => { if (info) onStatus?.(kind, info); }, [info, kind, onStatus]);
	const checkRequest = useRef(0);
	const nonSilentChecks = useRef(0);
	const check = useCallback(async (recheck: boolean, opts?: { silent?: boolean }) => {
		const silent = opts?.silent === true;
		const req = ++checkRequest.current;
		if (!silent) {
			nonSilentChecks.current++;
			setBusy(true);
		}
		try {
			const r = await api<CliInfo>(`/api/models/${kind}` + (recheck ? "/recheck" : ""), recheck ? { method: "POST" } : {});
			if (req !== checkRequest.current) return;
			setErr("");
			if (kind === "antigravity") {
				const prev = previous.current;
				const accountChanged = prev?.account?.profileId !== r.account?.profileId || prev?.loggedIn !== r.loggedIn || prev?.needsLogin !== r.needsLogin;
				if (accountChanged || r.quota?.available === false) deleteCachedProviderQuota("antigravity");
				if (r.loggedIn && !r.needsLogin && !r.operation) setOfficialLoginHint(false);
			}
			if (r.registered && !previous.current?.registered) changed.current?.();
			previous.current = r;
			setInfo(r);
		} catch (e) {
			if (req === checkRequest.current && !silent) {
				const raw = e instanceof Error ? e.message : String(e);
				setErr(kind === "antigravity" ? (sanitizeAntigravityText(raw) || "未能获取 Antigravity 状态，请稍后重试。") : raw);
			}
		} finally {
			if (!silent) {
				nonSilentChecks.current = Math.max(0, nonSilentChecks.current - 1);
				if (nonSilentChecks.current === 0) setBusy(false);
			}
		}
	}, [kind]);
	useEffect(() => {
		void check(false);
	}, [check]);
	const codexAccountsVersion = useStore((s) => s.codexAccountsVersion);
	const initialCodexVerRef = useRef(codexAccountsVersion);
	const claudeEgressVersion = useStore((s) => s.claudeEgressVersion);
	const egressVersion = useStore((s) => s.egressVersion);
	const settingsVersion = useStore((s) => s.settingsVersion);
	const initialClaudeEgressVerRef = useRef(claudeEgressVersion);
	const initialEgressVerRef = useRef(egressVersion);
	const initialSettingsVerRef = useRef(settingsVersion);
	useEffect(() => {
		if (kind !== "codex" || codexAccountsVersion === initialCodexVerRef.current) return;
		initialCodexVerRef.current = codexAccountsVersion;
		deleteCachedProviderQuota("codex");
		setCodexQuotaNonce((n) => n + 1);
		void check(true);
	}, [kind, codexAccountsVersion, check]);
	useEffect(() => {
		if (kind !== "claude-code" || claudeEgressVersion === initialClaudeEgressVerRef.current) return;
		initialClaudeEgressVerRef.current = claudeEgressVersion;
		void check(false);
	}, [kind, claudeEgressVersion, check]);
	useEffect(() => {
		if ((kind !== "antigravity" && kind !== "claude-code") || egressVersion === initialEgressVerRef.current) return;
		initialEgressVerRef.current = egressVersion;
		void check(false);
	}, [kind, egressVersion, check]);
	useEffect(() => {
		if (kind !== "antigravity" || settingsVersion === initialSettingsVerRef.current) return;
		initialSettingsVerRef.current = settingsVersion;
		void check(false, { silent: true });
	}, [kind, settingsVersion, check]);
	useEffect(() => {
		if (!info?.operation) return;
		const timer = window.setInterval(() => void check(false), 1000);
		return () => window.clearInterval(timer);
	}, [info?.operation, check]);
	const action = async (name: string) => {
		setBusy(true);
		setErr("");
		try {
			const res = await api<{ started?: boolean; ok?: boolean; mode?: string }>(`/api/models/${kind}/${name}`, {
				method: "POST",
				body: JSON.stringify({ methodId: info?.authMethods?.[0]?.id }),
			});
			if (kind === "antigravity") {
				deleteCachedProviderQuota("antigravity");
				if (name === "login" && res?.started && (res.mode === "official-cli" || !res.mode)) setOfficialLoginHint(true);
				if (name === "cancel") setOfficialLoginHint(false);
			}
			await check(false);
			changed.current?.();
		} catch (e) {
			const raw = e instanceof Error ? e.message : String(e);
			setErr(kind === "antigravity" ? (sanitizeAntigravityText(raw) || "操作未能完成，请稍后重试。") : raw);
		} finally { setBusy(false); }
	};
	const supported = info?.platformSupported !== false;
	const apiKey = info?.authType === "api-key";
	const isAgy = kind === "antigravity";
	const acpRequired = info?.reason === "acp_required";
	const agyNeedsRelogin = isAgy && !acpRequired && !!info?.needsLogin;
	const agyProxyBlocked = isAgy && info?.proxy?.ready === false;
	const agyQuotaUnsupported = isAgy && info?.quota?.available === false;
	const agyProfileDisplay = sanitizeAntigravityText(info?.account?.label) || sanitizeAntigravityText(info?.account?.profileId);
	const ready = supported && !info?.statusPending && !!info?.installed && !!info.registered && !acpRequired && !agyNeedsRelogin && (info.loggedIn || !!k.loginOptional);
	const isLocalAgy = isAgy && isLocalAgyPage();
	const agyQuota = useAgyQuota(isLocalAgy && !!info?.installed && !info.operation && !!info?.loggedIn && !acpRequired && !agyNeedsRelogin && !agyQuotaUnsupported, agyRecheckNonce);
	const acpReasonText = isAgy ? sanitizeAntigravityText(info?.reasonMessage) : (info?.reasonMessage ?? "").trim();
	const acpErrorText = isAgy ? sanitizeAntigravityText(info?.error) : (info?.error ?? "").trim();
	return (
		<div className="space-y-4" data-testid={`${kind}-card`} data-installed={String(!!info?.installed)} data-logged-in={String(!!info?.loggedIn)} data-registered={String(!!info?.registered)} data-platform-supported={String(supported)}>
			<div className="flex flex-wrap items-center gap-2.5 border-b border-line pb-3">
				<span aria-hidden className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${k.tone}`}>
					<Terminal size={18} />
				</span>
				<div className="min-w-[220px] flex-1 break-words">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-sm font-medium">{k.title}</span>
						{ready && <CheckCircle2 size={14} className="shrink-0 text-emerald-500" aria-label="可用" />}
						<Help>{k.help}</Help>
					</div>
					<div className="text-[11px] text-mut">{k.summary}</div>
				</div>
				<div className="flex flex-wrap items-center justify-end gap-1.5 sm:ml-auto" data-testid={`${kind}-actions`}>
					{info && (!supported ? (
						<Button size="sm" disabled><Download size={13} /> 安装</Button>
					) : info.operation ? (
						<Button size="sm" variant="outline" disabled={busy} onClick={() => void action("cancel")}>取消</Button>
					) : !info.installed ? (
						<Button size="sm" disabled={busy} onClick={() => void action("install")}><Download size={13} /> 安装</Button>
					) : !acpRequired && (!info.loggedIn || agyNeedsRelogin) && !apiKey ? (
						<Button size="sm" disabled={busy} onClick={() => void action("login")} data-testid={`${kind}-login`}><LogIn size={13} /> {agyNeedsRelogin ? "重新登录" : "登录"}</Button>
					) : info.updateAvailable ? (
						<Button size="sm" disabled={busy} onClick={() => void action("update")} data-testid={`${kind}-update`}>更新到 v{info.latestVersion}</Button>
					) : (
						<Button size="sm" variant="outline" disabled={busy} onClick={() => void action("check-update")} data-testid={`${kind}-check-update`}>检查更新</Button>
					))}
					<Button size="sm" variant="outline" disabled={busy || !!info?.operation} onClick={() => {
						if (isAgy) setAgyRecheckNonce((n) => n + 1);
						void check(true);
					}} data-testid={`${kind}-recheck`}>
						<RefreshCw size={13} className={busy ? "animate-spin motion-reduce:animate-none" : undefined} /> 重新检测
					</Button>
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid={`${kind}-status`}>
				{!info ? (
					<span className="text-mut">{err ? `检测失败：${err}` : "正在检测…"}</span>
				) : !supported ? (
					<Badge tone="zinc">这个平台暂不支持</Badge>
				) : info.statusPending ? (
					<Badge tone="zinc">{info.previousLoggedIn === undefined ? "登录状态待确认" : info.previousLoggedIn ? "此前已登录，当前待确认" : "此前未登录，当前待确认"}</Badge>
				) : !info.installed ? (
					<Badge tone="amber">没装</Badge>
				) : (
					<>
						<Badge tone="green">已安装{info.version ? ` v${info.version}` : ""}</Badge>
						<span data-testid={isAgy ? "antigravity-auth-badge" : undefined} className="inline-flex">
							<Badge tone={!acpRequired && !agyNeedsRelogin && info.loggedIn ? "green" : !acpRequired && k.loginOptional ? "zinc" : "amber"}>
								{acpRequired
									? "需升级"
									: apiKey
										? (info.loggedIn ? "已配置" : "需要在工具里配置")
										: agyNeedsRelogin
											? "需重新登录"
											: info.loginUnverified
												? "登录待验证"
												: info.loggedIn
													? (isAgy && info.authMode === "official-cli" ? "官方已登录" : "已登录")
													: k.loginOptional ? "未登录（可用免费模型）" : "未登录"}
							</Badge>
						</span>
						{agyProxyBlocked && <span data-testid="antigravity-proxy-badge" className="inline-flex"><Badge tone="amber">代理阻塞</Badge></span>}
						{info.untestedVersion && <Badge tone="zinc">这个版本还没测过</Badge>}
					</>
				)}
				{info?.operation && (
					<span role="status" className="text-mut">
						{info.operation === "login"
							? (isAgy
								? (officialLoginHint || info.authMode === "official-cli"
									? "正在通过官方 Antigravity 程序登录，请在打开的官方窗口中完成 Google 授权"
									: "正在登录，请在官方程序或打开的终端里完成")
								: info.authType === "terminal" || kind === "opencode-cli"
									? "正在登录，请在打开的终端里完成"
									: "正在登录，请在浏览器里完成")
							: info.operation === "install" ? "正在安装…" : "正在更新…"}
					</span>
				)}
				{supported && apiKey && <span className="text-mut">需要在工具里配置自己的模型服务，配好后点「重新检测」。</span>}
				{!info?.operation && info?.updateAvailable && <span className="text-mut">有新版本 v{info.latestVersion}</span>}
				{!info?.operation && info?.updateBlocked && <span className="text-mut">有新版本 v{info.latestVersion}，{info.updateBlocked}</span>}
				{info?.registered && !info.statusPending && <span className="text-mut">{k.models}</span>}
			</div>
			{info?.installed && !info.statusPending && acpRequired && (
				<div role="alert" className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-900 dark:text-amber-200" data-testid={`${kind}-upgrade-notice`}>
					<span>
						{acpReasonText && acpReasonText !== acpErrorText
							? `${acpReasonText} `
							: "当前 CLI 版本无法提供 ACP，需先升级官方 CLI 后再继续使用（暂不发起登录）："}
						{info.updateBlocked
							? sanitizeAntigravityText(info.updateBlocked)
							: info.updateAvailable
								? `请点击右上角「更新到 v${info.latestVersion}」完成升级。`
								: "请先点击右上角「检查更新」获取支持 ACP 的新版本并升级。"}
					</span>
				</div>
			)}
			{isAgy && info?.installed && !info.statusPending && (
				<div className="space-y-1.5 text-xs" data-testid="antigravity-status-details">
					{!acpRequired && officialLoginHint && (!info.loggedIn || agyNeedsRelogin) && !info.operation && (
						<div role="status" className="rounded-lg border border-line bg-hover/40 px-2.5 py-2 text-[11.5px] text-fg" data-testid="antigravity-login-started">
							已启动官方登录，请在官方 Antigravity 程序中完成 Google 授权；完成后点右上角「重新检测」同步状态。
						</div>
					)}
					{((!acpRequired && (agyNeedsRelogin || !info.loggedIn || info.authMode === "official-cli")) || agyProfileDisplay) && (
						<div
							role={!acpRequired && agyNeedsRelogin ? "alert" : undefined}
							className={!acpRequired && (agyNeedsRelogin || !info.loggedIn)
								? "rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-900 dark:text-amber-200"
								: "rounded-lg border border-line/80 bg-hover/25 px-2.5 py-1.5 text-[11.5px] text-mut"}
							data-testid="antigravity-auth-panel"
						>
							{!acpRequired && agyNeedsRelogin ? (
								<span>
									需要重新登录：当前官方登录已失效，请点右上角「重新登录」在官方 Antigravity 程序中完成 Google 授权。
									{agyProfileDisplay ? ` 当前档案：${agyProfileDisplay}` : ""}
								</span>
							) : !acpRequired && !info.loggedIn ? (
								<span>尚未登录：请点右上角「登录」，由官方 Antigravity 程序完成 Google 登录（已停用网页 RT 输入）。</span>
							) : (
								<span className="break-all">
									{acpRequired
										? `已保存官方档案：${agyProfileDisplay}`
										: info.authMode === "official-cli" ? "官方登录已就绪" : "当前已登录"}
									{!acpRequired && agyProfileDisplay ? ` · 当前官方档案：${agyProfileDisplay}` : ""}
								</span>
							)}
						</div>
					)}
					{(agyProxyBlocked || info.proxy?.enabled) && (
						<div
							role={agyProxyBlocked ? "alert" : undefined}
							className={agyProxyBlocked
								? "rounded-lg border border-red-500/35 bg-red-500/10 px-2.5 py-2 text-[11.5px] text-red-700 dark:text-red-300"
								: "rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11.5px] text-emerald-800 dark:text-emerald-200"}
							data-testid="antigravity-proxy-panel"
						>
							{agyProxyBlocked ? (
								<span>网络或代理阻塞：{sanitizeAntigravityText(info.proxy?.reason) || (info.proxy?.enabled ? "固定代理已启用但无法保证反重力的隔离出口，已拦截出网（不会回落直连）。" : "网络或代理连接受阻，请检查代理与网络环境。")}</span>
							) : (
								<span>代理状态：反重力专属固定代理已就绪</span>
							)}
						</div>
					)}
					{agyQuotaUnsupported && (
						<div className="rounded-lg border border-line bg-hover/35 px-2.5 py-1.5 text-[11.5px] text-mut2" data-testid="antigravity-quota-panel" data-reason={info.quota?.reason ?? "official-unsupported"}>
							额度状态：{isOfficialUnsupportedReason(info.quota?.reason) ? `${agyQuotaUnsupportedMessage(info.quota?.reason)}，模型与对话不受影响。` : sanitizeAntigravityText(info.quota?.reason) || "当前暂不支持查询实时额度。"}
						</div>
					)}
					{info.legacy?.rtImport === "deprecated" && (
						<p className="text-[11px] text-mut2" data-testid="antigravity-legacy-notice">已启用官方登录机制，旧版 RT 令牌导入与旧切号入口已停用。</p>
					)}
				</div>
			)}
			{isAgy && <AgyEgressSection disabled={busy || !!info?.operation} onChanged={() => void check(false)} />}
			{isLocalAgy && (
				<AgyAccountsSection
					disabled={busy || !!info?.operation}
					loggedIn={!acpRequired && !!info?.installed && info.loggedIn && !agyNeedsRelogin && !info.operation}
					cliInfo={info}
					quota={agyQuota}
					refreshTick={agyRecheckNonce}
					onChanged={() => void check(false, { silent: true })}
				/>
			)}
			{kind === "codex" && !!info?.loggedIn && !info.operation && (
				<ProviderQuotaSection key={codexQuotaNonce} provider="codex" active={!!info?.loggedIn} compact={false} />
			)}
			{kind === "codex" && (
				<CodexAccountsSection
					context="cli"
					disabled={busy || !!info?.operation}
					onChanged={() => {
						deleteCachedProviderQuota("codex");
						deleteCachedProviderQuota("openai-codex");
						setCodexQuotaNonce((n) => n + 1);
						void check(true);
						changed.current?.();
					}}
				/>
			)}
			{err && info && <div role="alert" className="break-words text-xs text-red-500">{err}</div>}
			{kind === "claude-code" && <ClaudeEgressSection disabled={busy || !!info?.operation} onChanged={() => void check(false)} />}
			{kind === "claude-code" && <ClaudeCustomModels onChanged={onChanged} />}
			{info?.registered && <CliModelLimitsSection kind={kind} onChanged={onChanged} />}
			{/* 装好但没登录时仅隐藏纯「需要登录」提示；真实登录/运行/安装/网络失败一律展示 */}
			{info && shouldShowCliError(info, acpRequired) && (
				<div className="break-all text-[11px] text-red-500" role="alert" data-testid={`${kind}-error`}>
					{formatCliErrorText(info, isAgy)}
				</div>
			)}
		</div>
	);
}

/** Claude Code 的「自定义模型」：填 `claude --model` 能接受的模型 ID，存服务端设置，改了立刻重新注册模型列表 */
function ClaudeCustomModels({ onChanged }: { onChanged?: () => void }) {
	const [list, setList] = useState<string[]>([]);
	const [id, setId] = useState("");
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const [open, setOpen] = useState(false);
	const url = "/api/models/claude-code/custom-models";
	useEffect(() => {
		api<{ models: string[] }>(url).then((r) => setList(r.models), () => {});
	}, []);
	const run = async (path: string, init: RequestInit, done?: () => void) => {
		setBusy(true);
		try {
			setList((await api<{ models: string[] }>(path, init)).models);
			setErr("");
			done?.();
			onChanged?.();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="border-t border-line pt-4 text-xs" data-testid="claude-custom-models">
			{/* 专业设置：默认收起（界面标准），标题旁显示已加几个 */}
			<Fold title="自定义模型" count={list.length} hint="选不到的版本可以加在这里" open={open} onToggle={() => setOpen(!open)} testId="claude-custom-fold">
				<div className="mt-1.5 space-y-1.5">
					<div className="text-[11px] text-mut">填 claude --model 能接受的模型 ID（比如 claude-opus-4-8）。填错的 ID 要到发消息时才会报错。</div>
					<form
						className="flex gap-1.5"
						onSubmit={(e) => {
							e.preventDefault();
							void run(url, { method: "POST", body: JSON.stringify({ id: id.trim() }) }, () => setId(""));
						}}
					>
						<Input value={id} onChange={(e) => setId(e.target.value)} placeholder="例如 claude-opus-4-8" maxLength={100} data-testid="claude-custom-input" />
						<Button size="sm" type="submit" disabled={busy || !id.trim()} data-testid="claude-custom-add">
							<Plus size={13} /> 添加
						</Button>
					</form>
					{err && <div className="text-[11px] text-red-500">{err}</div>}
					{list.length > 0 && (
						<ul className="max-h-32 space-y-1 overflow-y-auto" data-testid="claude-custom-list">
							{list.map((m) => (
								<li key={m} className="flex items-center gap-1.5 text-xs">
									<code className="min-w-0 flex-1 truncate rounded bg-hover px-1">{m}</code>
									<Button size="icon" variant="ghost" aria-label={`删除 ${m}`} disabled={busy} onClick={() => void run(`${url}?id=${encodeURIComponent(m)}`, { method: "DELETE" })}>
										<X size={13} />
									</Button>
								</li>
							))}
						</ul>
					)}
				</div>
			</Fold>
		</div>
	);
}

export const cliTitle = (kind: CliKind) => KINDS[kind]?.title ?? kind;

export const CLI_PROBE_CONCURRENCY = 2;

export function orderedCliKinds(): CliKind[] {
	const seen = new Set<CliKind>();
	return [...BRAIN_KINDS, ...CLI_KINDS].filter((k) => (seen.has(k) ? false : (seen.add(k), true)));
}

export async function runCliProbeQueue<T extends string>(items: readonly T[], concurrency: number, probe: (item: T, signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted || items.length === 0) return;
	const activeSignal = signal ?? new AbortController().signal;
	let cursor = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
		while (!activeSignal.aborted) {
			const idx = cursor++;
			if (idx >= items.length) return;
			try { await probe(items[idx], activeSignal); } catch {}
		}
	});
	await Promise.all(workers);
}

let cliStatusSnapshot: { scope: string | null; data: Partial<Record<CliKind, CliInfo>> } | null = null;
export const readCliStatusSnapshot = (scope: string | null = null): Partial<Record<CliKind, CliInfo>> => (cliStatusSnapshot?.scope === scope ? cliStatusSnapshot.data : {});
export const writeCliStatusSnapshot = (scope: string | null, data: Partial<Record<CliKind, CliInfo>>) => { cliStatusSnapshot = { scope, data }; };
export const clearCliStatusSnapshot = () => { cliStatusSnapshot = null; };

/** 轻量读取本机编程工具安装/登录状态，供左侧渠道栏分组排序（门控启动 + 并发限流 + 优先核心工具 + 快照缓存）。 */
export function useCliStatuses(enabled = true, cacheScope: string | null = null) {
	const [statuses, setStatuses] = useState<Partial<Record<CliKind, CliInfo>>>(() => readCliStatusSnapshot(cacheScope));
	const scopeRef = useRef(cacheScope);
	const reportGenRef = useRef<Partial<Record<CliKind, number>>>({});
	useEffect(() => {
		if (scopeRef.current === cacheScope) return;
		const prevScope = scopeRef.current;
		scopeRef.current = cacheScope;
		if (prevScope !== null || Object.keys(readCliStatusSnapshot(cacheScope)).length > 0) {
			reportGenRef.current = {};
			setStatuses(readCliStatusSnapshot(cacheScope));
		}
	}, [cacheScope]);
	useEffect(() => {
		if (!enabled) return;
		const controller = new AbortController();
		const activeScope = cacheScope;
		void runCliProbeQueue(
			orderedCliKinds(),
			CLI_PROBE_CONCURRENCY,
			async (kind, signal) => {
				const gen = reportGenRef.current[kind] ?? 0;
				const info = await api<CliInfo>(`/api/models/${kind}`, { signal });
				if (signal.aborted || scopeRef.current !== activeScope || (reportGenRef.current[kind] ?? 0) !== gen) return;
				setStatuses((prev) => {
					const next = { ...prev, [kind]: info };
					writeCliStatusSnapshot(activeScope, next);
					return next;
				});
			},
			controller.signal,
		);
		return () => controller.abort();
	}, [enabled, cacheScope]);
	const reportStatus = useCallback<StatusReport>((kind, info) => {
		reportGenRef.current[kind] = (reportGenRef.current[kind] ?? 0) + 1;
		setStatuses((prev) => {
			const old = prev[kind];
			if (old?.installed === info.installed && old?.loggedIn === info.loggedIn && old?.registered === info.registered && old?.platformSupported === info.platformSupported) return prev;
			const next = { ...prev, [kind]: info };
			writeCliStatusSnapshot(scopeRef.current, next);
			return next;
		});
	}, []);
	return { statuses, reportStatus };
}
