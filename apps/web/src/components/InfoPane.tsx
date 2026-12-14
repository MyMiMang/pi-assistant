import { ModelSettingsContent } from "./ModelSettingsContent";
import { registerWorkspace, updateWorkspace, useWorkspace, workspaceAction } from "../workspace";
import { TaskRow, taskTitle } from "./Tasks";
import { DesktopView } from "./DesktopView";
import { fmtMoney, useFx } from "./usage-fmt";
import { ChevronLeft, ChevronRight, Download, File, Folder, HardDrive } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
import { api, download } from "../api";
import { t } from "../i18n";
import { useStore } from "../store";
import type { Attachment, Helper } from "../types";
import { AuthImage } from "./Attachments";
import { openFilePreview } from "./FilePreview";
import { openImageViewer } from "./ImageViewer";
import { AgentEditor } from "./AgentEditor";
import { THINKING_LABEL, useConfiguredModels } from "./ModelPicker";
import { agentRelayThinkingChoice } from "../thinking-slider";
import { AgentComputer } from "./AgentComputer";
import { MemoryTab } from "./MemoryTab";
import { AgentExtensions } from "./AgentExtensions";
import { AgentSkills } from "./AgentSkills";
import { AgentHostTier, TIER_INFO, useHostControl, type Tier } from "./HostControl";
import { ResponsiveTabs } from "./ResponsiveTabs";
import { RoutinesTab } from "./RoutinesTab";
import { ProactiveTab, QuietHours } from "./Proactive";
import { Avatar, Button, fmtSize, fmtTime, Help } from "./ui";
import { RoomAgentActions } from "./RoomCards";

const TABS = [
	["overview", "概览"],
	["models", "模型"],
	["profile", "资料"],
	["capabilities", "能力"],
	["tasks", "任务"],
	["memory", "记忆"],
	["files", "文件"],
	["computer", "电脑"],
] as const;
const TASK_TABS = [["routines", "定时任务"], ["background", "执行记录"], ["proactive", "主动跟进"]] as const;
type DetailTab = typeof TABS[number][0];
type TaskTab = typeof TASK_TABS[number][0];

/** 同一聊天域内，每位助理只有一个详情实例；外部入口只切其分类。 */
export function openAgentDetails(agentId: string, tab: DetailTab = "overview", taskTab?: TaskTab) {
	const agent = useStore.getState().agents.find((a) => a.id === agentId);
	if (!agent) return;
	const key = `settings:agent:${agentId}`;
	const entry = { key, kind: "settings" as const, title: `${agent.name} · 助理详情`, testId: "workspace-agent-details", fixed: true,
		content: <InfoPane agentId={agentId} request={{ tab, taskTab }} /> };
	if (registerWorkspace(entry)) updateWorkspace(entry, useWorkspace.getState().scope);
}

/**
 * 助理设置（classic）：居中 64px 头像 + 单行文字分类；单聊与群成员共用同一套结构。
 * 群专属信息 / 私聊 / 复制入口沿用原组件（普通助理不显示群信息框）。
 * 资料页保留独立草稿与固定底部「保存资料」；其余分类都是即时保存的真实设置。
 */
function InfoPane({ agentId, request }: { agentId: string; request: { tab: DetailTab; taskTab?: TaskTab } }) {
	const [tab, setTab] = useState<DetailTab>(request.tab);
	const [taskTab, setTaskTab] = useState<TaskTab>(request.taskTab ?? "routines");
	const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
	const loadTasks = useStore((s) => s.loadTasks);
	// 首次打开才挂载编辑区域；切分类也保留资料草稿和模型设置的本地状态。
	const [visited, setVisited] = useState<DetailTab[]>([request.tab]);
	const go = (next: DetailTab) => {
		setTab(next);
		setVisited((old) => old.includes(next) ? old : [...old, next]);
	};
	useLayoutEffect(() => { go(request.tab); if (request.taskTab) setTaskTab(request.taskTab); }, [request]);
	useEffect(() => { void loadTasks(agentId).catch(() => {}); }, [agentId, loadTasks]);
	if (!agent) return null;
	return (
		<div className="pa-info flex h-full flex-col" data-agent-id={agentId}>
			<header className="pa-info-head scrollbar-thin">
				<div className="pa-info-identity" data-testid="agent-info-heading">
					<Avatar agentId={agent.id} text={agent.avatar} color={agent.color} size={64} running={agent.status === "running"} testId="agent-info-avatar" />
					<h2 className="pa-info-name">{agent.name}</h2>
					<p className={agent.description ? "pa-info-desc" : "pa-info-desc muted"} title={agent.description}>
						{agent.description || (agent.status === "running" ? t("正在工作") : t("空闲"))}
					</p>
				</div>
				<RoomAgentActions key={agent.id} agentId={agent.id} variant="pane" />
			</header>
			<ResponsiveTabs tabs={TABS} value={tab} onChange={(k) => go(k as DetailTab)} variant="plain" className="pa-info-tabs" testId="info-tabs" />
			{tab !== "profile" && tab !== "models" && <div className="pa-info-body scrollbar-thin min-h-0 flex-1 overflow-y-auto" data-testid="agent-info-content" key={tab}>
				{tab === "overview" && <Overview agentId={agentId} go={go} />}
				{tab === "capabilities" && <Capabilities agentId={agentId} />}
				{tab === "tasks" && <AgentTasks agentId={agentId} tab={taskTab} onChange={setTaskTab} />}
				{tab === "memory" && <MemoryTab agentId={agentId} />}
				{tab === "files" && <Files agentId={agentId} />}
				{tab === "computer" && <Computer agentId={agentId} />}
			</div>}
			{visited.includes("models") && <div className="pa-info-body scrollbar-thin min-h-0 flex-1 overflow-y-auto" hidden={tab !== "models"} data-testid={tab === "models" ? "agent-info-content" : undefined}><ModelSettingsContent agentId={agentId} active={tab === "models"} /></div>}
			{visited.includes("profile") && <div className={tab === "profile" ? "flex min-h-0 flex-1 flex-col" : "hidden"} hidden={tab !== "profile"} data-testid="agent-info-profile"><AgentEditor agent={agent} showModel={false} layout="profile" /></div>}
		</div>
	);
}

const EMPTY_HELPERS: Helper[] = [];

/** 概览：先看真实执行统计，再看三行配置摘要（大脑 / 操作你的电脑 / 任务），点哪行去哪个分类；不在这里再放一套编辑器。 */
export function Overview({ agentId, go }: { agentId: string; go: (tab: DetailTab) => void }) {
	const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
	const hasAgent = !!agent;
	const list = useStore((s) => s.tasks[agentId] ?? EMPTY_HELPERS);
	const routinesVersion = useStore((s) => s.routinesVersion);
	const fx = useFx();
	const catalog = useConfiguredModels();
	const host = useHostControl();
	const [routines, setRoutines] = useState<number | null>(null);
	const [u, setU] = useState<{ calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; unknownCalls: number }>({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknownCalls: 0 });
	useEffect(() => {
		if (!hasAgent) return;
		let off = false;
		api<unknown[]>(`/api/agents/${agentId}/routines`).then((r) => !off && setRoutines(r.length)).catch(() => !off && setRoutines(null));
		return () => { off = true; };
	}, [hasAgent, agentId, routinesVersion]);
	useEffect(() => {
		if (!hasAgent) return;
		let off = false;
		api<{ totals: typeof u }>(`/api/usage/summary?range=all&agent=${encodeURIComponent(agentId)}`).then((r) => !off && setU(r.totals)).catch(() => {});
		return () => { off = true; };
	}, [hasAgent, agentId]);
	if (!agent) return null;
	const model = catalog.models.find((m) => m.provider === agent.model?.provider && m.id === agent.model?.id);
	const effective = agent.thinking ? THINKING_LABEL[agent.thinking] ?? agent.thinking : "待确认";
	const thinking = !model
		? catalog.loading ? "正在加载档位…" : catalog.error ? "档位加载失败" : "请重新选择模型"
		: (model.effectiveCapability || model.provider === "antigravity") ? `思考 ${agentRelayThinkingChoice(agent, model.thinking ?? []).label}`
		: !model.thinking?.length ? "无思考档位"
		: agent.thinkingSetting == null ? `思考 跟随默认 · ${effective}`
		: agent.thinkingSetting !== agent.thinking ? `思考 ${THINKING_LABEL[agent.thinkingSetting] ?? agent.thinkingSetting} → ${effective}` : `思考 ${effective}`;
	const allowed = !!host.d && (host.d.settings.agents === "all" || host.d.settings.agents.includes(agentId));
	const tier = (host.d?.tiers?.[agentId] ?? host.d?.settings.defaultTier ?? "bounded") as Tier;
	const hostText = !host.d
		? host.err ? "状态读取失败" : "正在读取…"
		: !host.d.status.enabled ? "未开启"
			: !allowed ? "未授权本助理"
				: host.d.status.paused ? "已暂停" : TIER_INFO[tier].label;
	const done = list.filter((x) => x.status === "done").length;
	const running = list.filter((x) => x.status === "running").length;
	const brain = [model?.name ?? agent.model?.id ?? "未选择模型", thinking, model?.providerName].filter(Boolean).join(" · ");
	const taskText = [`${running} 个运行中`, `共 ${list.length} 个`, routines != null ? `${routines} 个定时` : null].filter(Boolean).join(" · ");
	return (
		<div className="text-sm" data-testid="agent-overview">
			<div className="pa-stats">
				<div>
					<b>{done}</b>
					<small>完成执行</small>
				</div>
				<div>
					<b>{fmtK(u.input + u.cacheRead + u.cacheWrite + u.output)}</b>
					<small>Token</small>
				</div>
				<div>
					<b>{u.calls && u.unknownCalls < u.calls ? fmtMoney(u.cost, fx) : "—"}</b>
					<small>花费<Help>按服务商公布的单价估算，以服务商账单为准；有调用没有价格时显示「—」。</Help></small>
				</div>
			</div>
			<h2 className="pa-info-h2">配置摘要</h2>
			<button type="button" className="pa-info-row" data-testid="overview-model-settings" onClick={() => go("models")}>
				<span className="pa-info-row-main"><strong>大脑</strong><small>{brain}</small></span>
				<ChevronRight size={16} className="pa-arrow" />
			</button>
			<button type="button" className="pa-info-row" data-testid="overview-host" onClick={() => go("computer")}>
				<span className="pa-info-row-main"><strong>操作你的电脑</strong><small>它能在你的电脑上做多少事</small></span>
				<span className="pa-info-row-value">{hostText}</span>
				<ChevronRight size={16} className="pa-arrow" />
			</button>
			<button type="button" className="pa-info-row" data-testid="overview-tasks" onClick={() => go("tasks")}>
				<span className="pa-info-row-main"><strong>任务</strong><small>{taskText}</small></span>
				<ChevronRight size={16} className="pa-arrow" />
			</button>
		</div>
	);
}
const fmtK = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

const SHOWN_IMAGES = 4;
const SHOWN_DOCS = 5;
/** 文件：按「你上传 / 助理交付」分组，图片与文档都能真实预览、下载；长文件名换行可读。 */
function Files({ agentId }: { agentId: string }) {
	const fileVersion = useStore((s) => s.fileVersion);
	const [files, setFiles] = useState<Attachment[]>([]);
	useEffect(() => {
		api(`/api/agents/${agentId}/files`).then(setFiles).catch(() => {});
	}, [agentId, fileVersion]);
	const groups = [
		{ key: "in" as const, label: "你上传" },
		{ key: "out" as const, label: "助理交付" },
	];
	const isImage = (f: Attachment) => f.mime.startsWith("image/") && f.mime !== "image/svg+xml";
	return (
		<div className="space-y-1" data-testid="agent-files">
			{files.length === 0 && <p className="py-6 text-center text-sm text-mut">还没有文件。你上传的文件和助理交付的成果会显示在这里。</p>}
			{groups.map((g) => {
				const items = files.filter((f) => (f.direction === "in" ? "in" : "out") === g.key);
				if (!items.length) return null;
				const images = items.filter(isImage);
				const docs = items.filter((f) => !isImage(f));
				const imageGrid = (list: Attachment[]) => list.length > 0 && (
							<div className="mb-2 grid grid-cols-2 gap-2">
								{list.map((f) => (
									<button key={f.fileId} type="button" className="block w-full overflow-hidden rounded-lg border border-line" onClick={() => openImageViewer({ authPath: `/api/files/${f.fileId}?inline=1`, alt: f.name, name: f.name, downloadPath: `/api/files/${f.fileId}` })} aria-label={`预览 ${f.name}`}>
										<AuthImage path={`/api/files/${f.fileId}?inline=1`} alt={f.name} className="aspect-[4/3] w-full cursor-zoom-in object-cover" />
									</button>
								))}
							</div>
						);
				const docRow = (f: Attachment) => (
							<div key={f.fileId} className="flex items-center gap-1 border-b border-line last:border-b-0">
								<button
									type="button"
									onClick={() => openFilePreview({ name: f.name, mime: f.mime, size: f.size, url: `/api/files/${f.fileId}`, downloadPath: `/api/files/${f.fileId}` })}
									className="flex min-w-0 flex-1 items-start gap-2.5 whitespace-normal py-2.5 text-left text-sm"
									title={`预览 ${f.name}`}
									aria-label={`预览 ${f.name}`}
									data-testid="info-file-open"
								>
									<File size={16} className="mt-0.5 shrink-0 text-mut2" />
									<span className="min-w-0 flex-1">
										<span className="block break-words [overflow-wrap:anywhere]">{f.name}</span>
										<span className="block text-xs text-mut2">{f.mime.split("/").pop()?.toUpperCase() ?? "文件"} · {fmtSize(f.size)}</span>
									</span>
								</button>
								<button
									type="button"
									className="pa-icon-btn ghost !h-8 !w-8 shrink-0"
									onClick={() => void download(`/api/files/${f.fileId}`, f.name)}
									title={`下载 ${f.name}`}
									aria-label={`下载 ${f.name}`}
									data-testid="info-file-download"
								>
									<Download size={14} />
								</button>
							</div>
						);
				// 默认露出几张图 / 几个文件，其余收进「全部 N 个」
				const more = images.length > SHOWN_IMAGES || docs.length > SHOWN_DOCS;
				return (
					<section key={g.key} data-testid={`agent-files-${g.key}`}>
						<h2 className="pa-info-h2">{g.label} · {items.length} 个</h2>
						{imageGrid(images.slice(0, SHOWN_IMAGES))}
						{docs.slice(0, SHOWN_DOCS).map(docRow)}
						{more && (
							<details className="pa-info-details" data-testid={`agent-files-${g.key}-more`}>
								<summary>全部 {items.length} 个<small>其余 {items.length - Math.min(images.length, SHOWN_IMAGES) - Math.min(docs.length, SHOWN_DOCS)} 个</small></summary>
								<div className="pa-info-details-body scrollbar-thin max-h-96 overflow-y-auto">
									{imageGrid(images.slice(SHOWN_IMAGES))}
									{docs.slice(SHOWN_DOCS).map(docRow)}
								</div>
							</details>
						)}
					</section>
				);
			})}
			<WorkspaceFolder agentId={agentId} />
		</div>
	);
}

/** 文件 › 工作文件夹：助理干活的目录，可逐级浏览、点文件下载（默认折叠）。 */
function WorkspaceFolder({ agentId }: { agentId: string }) {
	const workspace = useStore((s) => s.agents.find((a) => a.id === agentId)?.workspace ?? "");
	const dockerMode = useStore((s) => s.system?.sandbox.mode === "docker");
	const fileVersion = useStore((s) => s.fileVersion);
	const [path, setPath] = useState("");
	const [entries, setEntries] = useState<{ name: string; dir: boolean; size: number; mtime: number }[]>([]);
	const [rootCount, setRootCount] = useState<number | null>(null);
	useEffect(() => {
		api(`/api/agents/${agentId}/workspace?path=${encodeURIComponent(path)}`)
			.then((list) => {
				setEntries(list);
				if (!path) setRootCount(list.length);
			})
			.catch(() => setEntries([]));
	}, [agentId, path, fileVersion]);
	return (
		<details className="pa-info-details" data-testid="agent-workspace-details">
			<summary>
				工作文件夹
				<small>助理干活的目录{rootCount !== null ? ` · ${rootCount} 项` : ""}</small>
			</summary>
			<div className="pa-info-details-body">
				<div className="flex items-center gap-1 text-xs text-mut2">
					<HardDrive size={14} className="shrink-0" />
					<code className="break-all">{workspace}</code>
					<Help>{dockerMode ? "助理在 Docker 容器里干活，和你的电脑隔离。" : "助理直接在这个文件夹里干活；碰到有风险的操作会先问你。"}点文件可以下载。</Help>
				</div>
				<div className="flex items-center gap-1 text-xs text-mut2">
					{path && (
						<button onClick={() => setPath(path.split("/").slice(0, -1).join("/"))} className="rounded p-1 hover:bg-hover" aria-label="返回上级">
							<ChevronLeft size={14} />
						</button>
					)}
					<span className="break-all">/{path}</span>
				</div>
				<div className="space-y-0.5">
					{entries.length === 0 && <div className="text-xs text-mut2">空目录</div>}
					{entries.map((e) => (
						<button
							key={e.name}
							onClick={() => (e.dir ? setPath(path ? `${path}/${e.name}` : e.name) : download(`/api/agents/${agentId}/workspace/file?path=${encodeURIComponent(path ? `${path}/${e.name}` : e.name)}`, e.name))}
							className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover"
						>
							{e.dir ? <Folder size={15} className="text-accent" /> : <File size={15} className="text-mut2" />}
							<span className="min-w-0 flex-1 break-all">{e.name}</span>
							{!e.dir && (
								<>
									<span className="shrink-0 text-xs text-mut2">{fmtSize(e.size)}</span>
									<Download size={13} className="shrink-0 text-mut2" />
								</>
							)}
							{e.dir && <span className="shrink-0 text-xs text-mut2">{fmtTime(e.mtime)}</span>}
						</button>
					))}
				</div>
			</div>
		</details>
	);
}

/** 电脑：先是助理自己的电脑（桌面、共用 / 单独），再是它能在你电脑上做多少事，最后是全局设置入口。 */
function Computer({ agentId }: { agentId: string }) {
	return (
		<div className="text-sm" data-testid="agent-computer-tab">
			<h2 className="pa-info-h2 !mt-0">助理电脑 <Help>助理自己的一台电脑（浏览器、文件、登录状态都在里面），要用时自动开机，不碰你的电脑。</Help></h2>
			<p className="pa-info-lead">助理自己的电脑，用时自动开机</p>
			<DesktopView agentId={agentId} />
			<div className="mt-2"><AgentComputer agentId={agentId} /></div>
			<div className="mt-4"><AgentHostTier agentId={agentId} /></div>
			<button type="button" className="pa-info-row" onClick={() => useStore.getState().set({ settings: "host" })} data-testid="agent-host-open-settings">
				<span className="pa-info-row-main"><strong>全局电脑设置</strong><small>连接你的电脑、系统授权、暂停所有助理</small></span>
				<ChevronRight size={16} className="pa-arrow" />
			</button>
		</div>
	);
}

/** 能力：技能是主体（已启用直接列出、其余折叠）；扩展收进「高级」，各自保留启用数、全局管理与错误重试。 */
function Capabilities({ agentId }: { agentId: string }) {
	return (
		<div className="text-sm" data-testid="agent-capabilities-tab">
			<AgentSkills agentId={agentId} />
			<div className="mt-3">
				<AgentExtensions agentId={agentId} />
			</div>
		</div>
	);
}

function AgentTasks({ agentId, tab, onChange }: { agentId: string; tab: TaskTab; onChange: (tab: TaskTab) => void }) {
	const list = useStore((s) => s.tasks[agentId]) ?? [];
	return <div className="text-sm" data-testid="agent-tasks-tab">
		<ResponsiveTabs tabs={TASK_TABS} value={tab} variant="tabs" className="pa-info-subtabs" testId="agent-task-tabs" onChange={(k) => onChange(k as TaskTab)} />
		{tab !== "background" && <QuietHours agentId={agentId} />}
		{tab === "routines" && <RoutinesTab agentId={agentId} />}
		{tab === "proactive" && <ProactiveTab agentId={agentId} />}
		{tab === "background" && <section className="space-y-2" data-testid="agent-background-tasks">
			<h2 className="pa-info-h2">帮手</h2>
			{!list.length && <p className="text-sm text-mut">还没有帮手干过活。</p>}
			{/* 每一行都能点开看完整过程（复用帮手执行页；决策 0027：后台任务就是帮手，不再有只读的黑盒列表） */}
			{list.slice(0, 20).map((x) => <TaskRow key={x.id} testId="info-helper-row" id={x.id} title={x.title || taskTitle(x.task)} status={x.status} time={x.finished_at ?? x.created_at} onClick={x.conversation_id ? () => { workspaceAction({ type: "collapse" }); useStore.getState().openSubagent({ id: x.id, task: x.title || x.task, agent_id: x.agent_id, conversation_id: x.conversation_id! }); } : undefined} />)}
			{!!list.length && <p className="text-xs text-mut2">显示“完成”只代表这次跑完了，事情办没办成记得看一眼结果。</p>}
		</section>}
	</div>;
}
