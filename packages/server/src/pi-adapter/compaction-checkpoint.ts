/** Durable intermediate summaries use Pi's public custom entries, never LLM messages. */
import { createHash } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { summaryPlan } from "./compaction-budget.ts";
import { BLOCK_CHECKPOINT_TYPE } from "./compaction-blocks.ts";

export const CHECKPOINT_TYPE = "pia-compaction-checkpoint";
// Bump when source serialization/summary meaning changes. Length guidance keeps v3 sources
// compatible; complete oversized replies are durable candidates and must be reduced before use.
const CHECKPOINT_VERSION = 3;
export type SummaryCheckpoint = { identity: string; prefix: string; completed: number; summary: string };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const compactionModelRoute = (m: Model<string> | undefined) => m && JSON.stringify([m.provider, m.id, m.api, m.baseUrl, m.contextWindow, m.maxTokens]);
export const compactionAnchor = (entries: readonly SessionEntry[]) => entries.findLast(e =>
	e.type !== "usage" && !(e.type === "custom" && (e.customType === CHECKPOINT_TYPE || e.customType === BLOCK_CHECKPOINT_TYPE)))?.id;

export function summaryCheckpoints(model: Model<string>, plan: ReturnType<typeof summaryPlan>, entries: readonly SessionEntry[]) {
	const identity = hash(JSON.stringify([CHECKPOINT_VERSION, compactionModelRoute(model), plan.output, plan.carry, plan.budget, plan.focus]));
	const prefixes = [identity];
	for (const part of plan.parts) prefixes.push(hash(prefixes.at(-1)! + part));
	let resume = { completed: 0, summary: "" };
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "compaction") break; // A committed compaction starts a new source history.
		if (entry.type !== "custom" || entry.customType !== CHECKPOINT_TYPE) continue;
		const data = entry.data as Partial<SummaryCheckpoint> | null;
		if (!data || data.identity !== identity || !Number.isSafeInteger(data.completed) || data.completed! <= 0 ||
			data.completed! > plan.parts.length || data.prefix !== prefixes[data.completed!] || typeof data.summary !== "string" ||
			!data.summary.trim()) continue;
		resume = { completed: data.completed!, summary: data.summary };
		break;
	}
	return { resume, checkpoint: (completed: number, summary: string): SummaryCheckpoint => ({ identity, prefix: prefixes[completed], completed, summary }) };
}
