import { useEffect, useState } from "react";
import { Archive, Eye, Flag, LocateFixed } from "lucide-react";
import { api } from "../api";
import { isWorkspaceCoveringChat } from "../read-visibility";
import { useStore } from "../store";
import { workspaceAction } from "../workspace";
import type { ProjectProgress, ProjectWaiting, Room, RoomProject } from "../types";
import { PROJECT_STATUS, PlanBody } from "./RoomCards";
import { Badge, Fold, Help, cx, fmtTime, useConfirm } from "./ui";
import { SidePanel, activateWorkspace } from "./SidePanel";
import { ProjectFilter } from "./RoomProjectFilter";
import { WorkItemsButton } from "./WorkItems";

const STAGE_STATE: Record<string, string> = { todo: "没开始", doing: "进行中", done: "已完成" };

/** 项目面板里方案下面的进度清单：阶段 + 任务（名字 / 负责人 / 状态 / 等谁），没写阶段的任务放「其他任务」。noTasks = 单聊项目：只有阶段、没有任务清单。 */
export function ProjectProgressView({ progress, noTasks }: { progress: ProjectProgress; noTasks?: boolean }) {
	const groups = [
		...progress.stages.map((s) => ({ key: s.name, label: s.name, state: s.state as string | null, items: s.items })),
		...(progress.other.length ? [{ key: "__other", label: "其他任务", state: null, items: progress.other }] : []),
	];
	if (!groups.length) return null;
	return (
		<div className="pa-work-block" data-testid="room-project-progress">
			<h4>进度清单</h4>
			<div className="max-h-56 space-y-2 overflow-y-auto">
				{groups.map((g) => (
					<div key={g.key}>
						<div className="flex items-center gap-2">
							<b className="text-sm">{g.label}</b>
							{g.state ? <Badge tone={g.state === "done" ? "green" : g.state === "doing" ? "accent" : "zinc"}>{STAGE_STATE[g.state]}</Badge> : null}
						</div>
						<div className={noTasks ? undefined : "mt-1 space-y-1"}>
							{noTasks ? null : g.items.length ? g.items.map((it) => (
								<div key={it.id} className="flex flex-wrap items-baseline gap-1 text-xs" data-testid="room-progress-item">
									<span className="min-w-0 truncate">{it.title}</span>
									<small className="text-mut2">{it.ownerName || "未安排负责人"} · {it.statusLabel}{it.waitingFor.length ? ` · 等：${it.waitingFor.join("、")}` : ""}</small>
								</div>
							)) : <p className="text-xs text-mut2">还没有任务。</p>}
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

/** 管理者请用户看一眼的关键点（项目有 waiting 才显示）：说清看什么、为什么现在看；答复在群里的提问卡上。 */
function WaitingBlock({ w, roomId }: { w: ProjectWaiting; roomId?: string }) {
	const jumpToCard = () => {
		if (!w.messageId || !roomId) return;
		window.dispatchEvent(new CustomEvent("pia:room-jump", { detail: { roomId, messageId: w.messageId } }));
	};
	return (
		<div className="pa-work-block !border-amber-500/50 !bg-amber-500/5" data-testid="room-project-waiting">
			<h4 className="!text-amber-700 dark:!text-amber-400"><Eye className="pa-ic" />等你看一眼：{w.checkpoint}</h4>
			{w.message ? <p>{w.message}</p> : null}
			<small>问题卡在群里，你答复后就接着往下做；不受影响的部分照常在做。</small>
			{w.messageId && roomId ? (
				<div className="mt-1">
					<button type="button" className="pa-chip sm" onClick={jumpToCard} data-testid="room-project-waiting-jump">
						<LocateFixed className="pa-ic" />去群里查看提问卡
					</button>
				</div>
			) : null}
		</div>
	);
}

/** 监听任务看板 / 项目关键点发出的原卡片定位事件；覆盖主聊的窄屏或放大工作区会自动收起露出高亮卡片。 */
export function useRoomJumpEvent(roomId: string, jump: (mid: string) => void) {
	useEffect(() => {
		const onJump = (e: Event) => {
			const d = (e as CustomEvent).detail as { roomId?: string; messageId?: string } | undefined;
			if (!d?.messageId || (d.roomId && d.roomId !== roomId)) return;
			if (isWorkspaceCoveringChat()) workspaceAction({ type: "collapse" });
			jump(d.messageId);
		};
		window.addEventListener("pia:room-jump", onJump);
		return () => window.removeEventListener("pia:room-jump", onJump);
	}, [roomId, jump]);
}

/** 群聊顶部和干活相关的入口：任务看板、项目（RoomChat 只引这一个，换群时一起重挂）。 */
export function RoomWorkButtons({ room }: { room: Room }) {
	return <><WorkItemsButton room={room} /><ProjectFilter room={room} /><ProjectsButton room={room} /></>;
}

/**
 * 群聊顶部的「项目」入口：没有待确认 / 进行中的项目时不显示。
 * 一个项目显示名称 + 状态，多个显示「项目 N」；点开看方案、停下项目、翻已结束的项目。
 * 立项不在这里：用户在群里跟管理者说要做的事，管理者出方案卡，用户确认后项目开始。
 */
export const ProjectsButton = ({ room }: { room: Room }) => <ProjectsPanel base={`/api/rooms/${room.id}`} roomId={room.id} projects={room.projects ?? []} refresh={() => useStore.getState().loadRooms()} />;

/** 面板里要用的项目字段（群聊项目和单聊项目共有的部分）。 */
export type PanelProject = Omit<RoomProject, "roomId">;

export const STALE_PROJECT_MS = 14 * 24 * 60 * 60 * 1000;

/** 超过 14 天未更新的待确认 / 进行中项目（纯逻辑，仅用于温和提醒，不自动改动项目状态）。 */
export function isStaleProject(
	p: Pick<PanelProject, "status" | "updatedAt" | "confirmedAt" | "createdAt">,
	nowMs: number = Date.now(),
): boolean {
	if (p.status !== "active" && p.status !== "proposed") return false;
	const lastActive = p.updatedAt ?? p.confirmedAt ?? p.createdAt;
	return Number.isFinite(lastActive) && nowMs - lastActive > STALE_PROJECT_MS;
}

/**
 * 项目入口 + 面板（群聊和单聊共用）：base 是接口前缀（/api/rooms/:id 或 /api/conversations/:id），refresh 在停下 / 恢复后重新取项目；
 * solo = 单聊：说话对象是「我」（助理自己）而不是管理者，没有关键点等待和任务清单，也没有「接着做」。
 */
export function ProjectsPanel({ base, roomId, projects, refresh, solo }: { base: string; roomId?: string; projects: PanelProject[]; refresh: () => Promise<unknown> | void; solo?: boolean }) {
	const [open, setOpen] = useState(false);
	const panelKey = `projects:${base}`;
	const show = () => { if (!activateWorkspace(panelKey)) setOpen(true); };
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const [ended, setEnded] = useState<PanelProject[] | null>(null);
	const [showEnded, setShowEnded] = useState(false);
	const [dlg, ask] = useConfirm();
		// 项目都结束后入口隐藏，面板也要关掉：否则下次出新方案时会带着旧的打开状态自己弹出来
	useEffect(() => { if (!projects.length) setOpen(false); }, [projects.length]);
	if (!projects.length) return null;
	const one = projects.length === 1 ? projects[0] : null;
	const active = projects.some((p) => p.status === "active");
	const waiting = projects.some((p) => p.status === "active" && p.waiting);
	// 进行中项目显示阶段进度；没有阶段信息（旧数据或字段还没来）就退回原来的状态文字
	const chipLabel = (p: PanelProject) => {
		const prog = p.progress;
		if (p.status === "active" && p.waiting) return "等你看一眼";
		if (p.status === "active" && prog) {
			if (prog.stages.length > 0) return `阶段 ${(prog.currentStage ?? prog.stages.length - 1) + 1}/${prog.stages.length}`;
			return `已完成 ${prog.done}/${prog.total}`;
		}
		return PROJECT_STATUS[p.status];
	};
	const loadEnded = async () => {
		setErr("");
		try {
			const r = await api<{ projects: PanelProject[] }>(`${base}/projects?all=1`);
			setEnded(r.projects.filter((p) => p.status !== "proposed" && p.status !== "active"));
		} catch (e) {
			setErr((e as Error).message);
		}
	};
	const updateProject = async (p: PanelProject, action: "stop" | "resume" | "dismiss") => {
		setBusy(true);
		setErr("");
		try {
			await api(`${base}/projects/${p.id}/${action}`, { method: "POST" });
			await refresh();
			if (ended) void loadEnded();
		} catch (e) {
			setErr((e as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const stop = async (p: PanelProject) => {
		if (await ask({ title: `停下项目「${p.title}」？`, body: solo ? "我手上正在做的活会停下，进度保留。" : "这个项目下正在做的任务会暂停，进度保留；想继续就在群里跟管理者说。", ok: "停下", danger: true })) await updateProject(p, "stop");
	};
	const archiveStale = async (p: PanelProject) => {
		if (
			await ask({
				title: `搁置归档项目「${p.title}」？`,
				body: "进度保留，不再占用日常对话上下文，之后随时可在已结束项目中查看。",
				ok: "搁置归档",
			})
		) {
			await updateProject(p, p.status === "proposed" ? "dismiss" : "stop");
		}
	};
	const now = Date.now();
	return (
		<>
			<button className={cx("pa-chip", active && "pa-chip-on", waiting && "!border-amber-500/60 !bg-amber-500/10 !text-amber-700 dark:!text-amber-400")} data-waiting={waiting ? "1" : undefined} onClick={show} data-testid="room-projects-chip" aria-label="项目" title={projects.map((p) => `${p.title}（${PROJECT_STATUS[p.status]}）`).join("\n")}>
				<Flag className="pa-ic" />
				{one ? (
					<span className="flex min-w-0 items-center gap-1 max-sm:hidden">
						<span className="max-w-[10rem] truncate">{one.title}</span>
						<small className="shrink-0 text-[11px] opacity-80">· {chipLabel(one)}</small>
					</span>
				) : (
					<span className="max-sm:hidden">项目 {projects.length}{waiting ? " · 等你看一眼" : ""}</span>
				)}
				{waiting ? <i className="h-2 w-2 shrink-0 rounded-full bg-amber-500 sm:hidden" aria-hidden /> : null}
			</button>
			<SidePanel panelKey={panelKey} kind="projects" open={open} onClose={() => setOpen(false)} title="项目" testId="room-projects-panel">
				<div className="space-y-3 p-4">
					<p className="flex items-center gap-1 text-xs text-mut2">
						{solo ? "我按方案一步步推进，只有需要你看一眼或拍板的事才找你。" : "管理者按方案分工推进，只有需要你看一眼或拍板的事才找你。"}
						<Help>{solo ? "遇到多步骤的大事，我会先出一份方案卡，你确认后项目才开始。想改方案直接跟我说。" : "想做一件新事，直接在群里跟管理者说；管理者会先出一份方案卡，你确认后项目才开始。想改方案也直接在群里说。"}</Help>
					</p>
					{projects.map((p) => {
						const stale = isStaleProject(p, now);
						const showActions = p.status === "active" || (solo && p.status === "proposed") || stale;
						return (
							<div key={p.id} className="pa-project" data-testid="room-project-item" data-status={p.status}>
								<div className="pa-project-head flex-wrap">
									<b>{p.title}</b>
									<div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
										{stale && (
											<span data-testid="room-project-stale">
												<Badge tone="amber">长期未更新</Badge>
											</span>
										)}
										<span className="pa-tag !ml-0">{PROJECT_STATUS[p.status]}</span>
									</div>
								</div>
								{p.status === "active" && p.waiting ? <WaitingBlock w={p.waiting} roomId={roomId} /> : null}
								<PlanBody plan={p.plan} solo={solo} />
								{p.status === "proposed" && <p className="text-xs text-mut2">方案卡在{solo ? "聊天" : "群"}里，确认后开始。</p>}
								{p.draft && <p className="text-xs text-mut2">有一份改过的方案在{solo ? "聊天" : "群"}里等你确认；确认前按原方案继续。</p>}
								{p.status === "active" && p.progress ? <ProjectProgressView progress={p.progress} noTasks={solo} /> : null}
								{showActions && (
									<div className="flex flex-wrap justify-end gap-2">
										{stale && (
											<button className="pa-btn sm" disabled={busy} onClick={() => void archiveStale(p)} data-testid="room-project-archive-stale">
												搁置归档
											</button>
										)}
										{p.status === "active" && (
											<button className="pa-btn sm" disabled={busy} onClick={() => void stop(p)} data-testid="room-project-stop">
												停下这个项目
											</button>
										)}
										{solo && p.status === "proposed" && (
											<button className="pa-btn sm" disabled={busy} onClick={() => void updateProject(p, "dismiss")} data-testid="room-project-dismiss">
												先不做
											</button>
										)}
									</div>
								)}
							</div>
						);
					})}
					{err ? <p className="pa-work-error" role="alert">{err}</p> : null}
					<Fold icon={Archive} title="已结束的项目" count={ended?.length} open={showEnded} onToggle={() => { if (!showEnded && !ended) void loadEnded(); setShowEnded(!showEnded); }} testId="room-projects-ended">
						{!ended ? (
							<p className="text-xs text-mut2">加载中…</p>
						) : !ended.length ? (
							<p className="text-xs text-mut2">还没有结束的项目。</p>
						) : (
							<div className="max-h-64 overflow-y-auto">
								{ended.map((p) => (
									<div key={p.id} className="pa-project-ended" data-testid="room-project-ended-item" data-status={p.status}>
										<div className="flex items-start justify-between gap-2">
											<b>{p.title}<small className="ml-1.5 font-normal">{PROJECT_STATUS[p.status]}{p.endedAt ? ` · ${fmtTime(p.endedAt)}` : ""}</small></b>
											{p.status === "stopped" && !solo ? <button className="pa-btn sm ghost shrink-0" disabled={busy} onClick={() => void updateProject(p, "resume")} data-testid="room-project-resume">接着做</button> : null}
										</div>
										{p.summary && <span className="text-mut">{p.summary}</span>}
										{p.status === "stopped" && p.progress ? <ProjectProgressView progress={p.progress} noTasks={solo} /> : null}
									</div>
								))}
							</div>
						)}
					</Fold>
				</div>
			</SidePanel>
			{dlg}
		</>
	);
}
