import { useCallback, useEffect, useRef, useState } from "react";
import { api, getActivePeerId, getTargetEpoch } from "../api";
import type { ChatProject } from "../types";
import { ProjectsPanel } from "./RoomWork";

const inflight = new Map<string, Promise<ChatProject[]>>();
if (typeof window !== "undefined") window.addEventListener("pia-target-reset", () => inflight.clear());

function fetchChatProjects(conversationId: string): Promise<ChatProject[]> {
	const key = `${getActivePeerId() ?? "local"}:${getTargetEpoch()}:${conversationId}`;
	let p = inflight.get(key);
	if (!p) {
		p = api<{ projects: ChatProject[] }>(`/api/conversations/${conversationId}/projects`)
			.then((r) => (Array.isArray(r?.projects) ? r.projects : []))
			.finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
		inflight.set(key, p);
	}
	return p;
}

/**
 * 单聊顶部的「项目」入口（docs/design/group-team.md §13）：和群聊同一个入口 + 面板（RoomWork 的 ProjectsPanel），
 * 数据来自 /api/conversations/:cid/projects。没有待确认 / 进行中的项目时不显示。
 * version 仅在方案卡 / 项目系统通知 / 交付卡变化时变更，普通消息和流式增量不重拉。
 */
export function ChatProjectsButton({ conversationId, version }: { conversationId: string | null; version: string }) {
	const [projects, setProjects] = useState<ChatProject[]>([]);
	// 连续几条消息会连着触发好几次取数：只认最后一次发出的请求，先发的后到也不能盖掉新结果
	const seq = useRef(0);
	const load = useCallback(async () => {
		const mine = ++seq.current;
		if (!conversationId) return setProjects([]);
		try {
			const next = await fetchChatProjects(conversationId);
			if (mine === seq.current) setProjects(next);
		} catch {
			/* 取不到就保持原样，下次消息变化再取 */
		}
	}, [conversationId]);
	useEffect(() => {
		setProjects([]);
	}, [conversationId]);
	useEffect(() => {
		void load();
	}, [load, version]);
	if (!conversationId) return null;
	return <ProjectsPanel key={conversationId} solo base={`/api/conversations/${conversationId}`} projects={projects} refresh={load} />;
}
