import { getSetting, setSetting, db } from "../db.ts";
import { getAgent } from "./rows.ts";

type ModelRef = { provider: string; id: string };
const generations = new Map<string, AbortController>();
const signalFor = (key: string) => {
	let current = generations.get(key);
	if (!current) generations.set(key, current = new AbortController());
	return current.signal;
};
const changed = (key: string) => {
	const previous = generations.get(key);
	generations.delete(key);
	previous?.abort(new Error("整理期间模型已切换，请按新选择重新整理。"));
};
export const compactionSelectionSignal = (agentId: string, usesDefault: boolean) => usesDefault
	? AbortSignal.any([signalFor(`agent:${agentId}`), signalFor("default")]) : signalFor(`agent:${agentId}`);
export const clearCompactionSelection = (agentId: string) => changed(`agent:${agentId}`);
export const _compactionSelectionKeys = () => [...generations.keys()];

export function saveAgentModel(id: string, model: ModelRef | null) {
	const previous = getAgent(id);
	if (!previous || (previous.model_provider === (model?.provider ?? null) && previous.model_id === (model?.id ?? null))) return;
	db.prepare("UPDATE agents SET model_provider=?, model_id=? WHERE id=?").run(model?.provider ?? null, model?.id ?? null, id);
	changed(`agent:${id}`);
}

export function saveDefaultModel(model: ModelRef) {
	const previous = getSetting<ModelRef | null>("defaultModel", null);
	if (previous?.provider === model.provider && previous.id === model.id) return;
	setSetting("defaultModel", model);
	changed("default");
}
