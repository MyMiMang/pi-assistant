/**
 * 「唯一终身主会话」与主 store 之间的极简 WS 事件桥与开关拉取辅助，
 * 避免膨胀 apps/web/src/store.ts，同时复用 getTargetEpoch() 防止切换目标电脑串台。
 */
import { api, getTargetEpoch } from "../api";

export interface OneAgentWsEvent {
	type: "one_agent.event";
	seq?: number;
	eventSeq?: number;
	kind: string;
	payload?: Record<string, unknown>;
}

const listeners = new Set<(e: OneAgentWsEvent) => void>();

export function subscribeOneAgentEvents(fn: (e: OneAgentWsEvent) => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

export function dispatchOneAgentWsEvent(ev: OneAgentWsEvent, onConfigEnabled: (enabled: boolean) => void): void {
	if (ev.kind === "config.changed" && typeof ev.payload?.enabled === "boolean") {
		onConfigEnabled(ev.payload.enabled);
	}
	for (const fn of [...listeners]) fn(ev);
}

export async function fetchOneAgentEnabled(
	getCurrent: () => boolean | null,
	apply: (enabled: boolean) => void,
): Promise<boolean> {
	const epoch = getTargetEpoch();
	try {
		const cfg = await api<{ enabled?: boolean }>("/api/one-agent/config");
		if (epoch !== getTargetEpoch()) return !!getCurrent();
		const enabled = !!cfg?.enabled;
		apply(enabled);
		return enabled;
	} catch {
		if (epoch === getTargetEpoch()) apply(false);
		return false;
	}
}
