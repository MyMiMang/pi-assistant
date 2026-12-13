import { api, getTargetEpoch } from "./api";
import { LatestWrite, SerialWriteQueue } from "./latest-write";
import { useStore } from "./store";

type AgentRecord = Record<string, unknown>;

export interface ModelSaveDeps {
	getEpoch: () => number;
	patch: (agentId: string, body: Record<string, unknown>) => Promise<AgentRecord>;
	listAgents: () => Promise<{ id: string; fast?: boolean }[]>;
	getAgentFast: (agentId: string) => boolean;
	updateAgent: (agentId: string, patch: Record<string, unknown>) => void;
}

const MODEL_FIELDS = ["model", "model_provider", "model_id", "thinking", "thinkingSetting", "thinkingSource", "thinkingDefault"] as const;
const THINKING_FIELDS = ["thinking", "thinkingSetting", "thinkingSource", "thinkingDefault"] as const;

/**
 * 助理模型 / 思考强度 / Fast 的目标隔离串行保存队列（纯逻辑工厂，便于单测）。
 * 每次真正发起 PATCH 及落地响应前都校验目标电脑代次（targetEpoch），切换电脑后丢弃旧目标排队写入，
 * 绝不把电脑 A 排队中的保存发给电脑 B，也不让旧目标结果或报错污染新目标状态。
 */
export function createModelSaveController(deps: ModelSaveDeps) {
	const modelQueues = new Map<string, SerialWriteQueue>();
	const fastWriters = new Map<string, LatestWrite>();
	const fastQueues = new Map<string, SerialWriteQueue>();
	let lastEpoch = -1;

	const syncEpoch = (epoch: number) => {
		if (lastEpoch === epoch) return;
		lastEpoch = epoch;
		modelQueues.clear();
		fastQueues.clear();
		for (const w of fastWriters.values()) w.invalidate();
		fastWriters.clear();
	};

	const reset = () => {
		lastEpoch = -1;
		modelQueues.clear();
		fastQueues.clear();
		for (const w of fastWriters.values()) w.invalidate();
		fastWriters.clear();
	};

	const keyOf = (epoch: number, agentId: string) => `${epoch}:${agentId}`;

	const fastWriter = (epoch: number, agentId: string, confirmed: boolean): LatestWrite => {
		const k = keyOf(epoch, agentId);
		const existing = fastWriters.get(k);
		if (existing) return existing;
		const created = new LatestWrite(confirmed ? "1" : "0");
		fastWriters.set(k, created);
		return created;
	};

	const patchAgent = async (agentId: string, body: Record<string, unknown>): Promise<boolean> => {
		const sendEpoch = deps.getEpoch();
		syncEpoch(sendEpoch);
		const k = keyOf(sendEpoch, agentId);
		let queue = modelQueues.get(k);
		if (!queue) modelQueues.set(k, (queue = new SerialWriteQueue()));
		return queue.run(async () => {
			if (deps.getEpoch() !== sendEpoch) return false;
			try {
				const a = await deps.patch(agentId, body);
				if (deps.getEpoch() !== sendEpoch) return false;
				const fields = "model" in body ? MODEL_FIELDS : THINKING_FIELDS;
				const changed = Object.fromEntries(fields.map((f) => [f, a[f]]));
				deps.updateAgent(agentId, changed);
				return true;
			} catch (e) {
				if (deps.getEpoch() !== sendEpoch) return false;
				throw e;
			}
		});
	};

	const patchAgentFast = async (agentId: string, next: boolean): Promise<boolean> => {
		const sendEpoch = deps.getEpoch();
		syncEpoch(sendEpoch);
		const w = fastWriter(sendEpoch, agentId, deps.getAgentFast(agentId));
		const gen = w.begin();
		deps.updateAgent(agentId, { fast: next });
		const k = keyOf(sendEpoch, agentId);
		let queue = fastQueues.get(k);
		if (!queue) fastQueues.set(k, (queue = new SerialWriteQueue()));
		return queue.run(async () => {
			if (deps.getEpoch() !== sendEpoch) return false;
			try {
				const a = await deps.patch(agentId, { fast: next });
				if (deps.getEpoch() !== sendEpoch || !w.isCurrent(gen)) return false;
				const confirmed = a.fast === true;
				w.confirm(gen, confirmed ? "1" : "0");
				deps.updateAgent(agentId, { fast: confirmed });
				return true;
			} catch (e) {
				if (deps.getEpoch() !== sendEpoch) return false;
				const r = w.fail(gen);
				if (!r.rollback) return false;
				let truth: boolean | null = null;
				try {
					const fresh = (await deps.listAgents()).find((x) => x.id === agentId);
					if (fresh) truth = fresh.fast === true;
				} catch {}
				if (deps.getEpoch() !== sendEpoch || !w.isCurrent(gen)) return false;
				const value = truth ?? (r.value === "1");
				if (truth !== null) w.confirm(gen, truth ? "1" : "0");
				deps.updateAgent(agentId, { fast: value });
				throw e;
			}
		});
	};

	return { patchAgent, patchAgentFast, reset };
}

const defaultController = createModelSaveController({
	getEpoch: getTargetEpoch,
	patch: (agentId, body) => api<AgentRecord>(`/api/agents/${agentId}`, { method: "PATCH", json: body }),
	listAgents: () => api<{ id: string; fast?: boolean }[]>("/api/agents"),
	getAgentFast: (agentId) => useStore.getState().agents.find((a) => a.id === agentId)?.fast === true,
	updateAgent: (agentId, changed) => useStore.setState((s) => ({ agents: s.agents.map((x) => (x.id === agentId ? { ...x, ...changed } : x)) })),
});

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", defaultController.reset);
}

export const patchAgent = defaultController.patchAgent;
export const patchAgentFast = defaultController.patchAgentFast;
export const resetModelSaveQueues = defaultController.reset;
