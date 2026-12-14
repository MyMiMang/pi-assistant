import type { Model } from "@earendil-works/pi-ai";
import { reservedOutputTokens } from "./budget-meter.ts";
import { CLI_PROVIDER_IDS } from "./cli-models/provider.ts";

export const AGY_INPUT_MAX_CHARS = 60_000;
export const WRAPPER_RESERVE = 2048;
type Route = { api?: string; provider: string };
export function channelCapabilities(model: Route | undefined) {
	const nativeExecution = !!model && model.api === `${model.provider}-acp-native`;
	const ownsContext = !!model && (nativeExecution || CLI_PROVIDER_IDS.includes(model.provider));
	return {
		ownsContext, nativeExecution, supportsSummary: !nativeExecution,
		passthroughExtendedEffort: model?.provider === "codex" && model.api === "codex-app-server",
		rawEffort: model?.provider === "antigravity" && model.api === "antigravity-cli",
		freshInputMaxChars: model?.api === "antigravity-cli" ? AGY_INPUT_MAX_CHARS : undefined,
		tracksCompactionEntry: ownsContext && !nativeExecution, abortsOnModelSwitch: ownsContext,
	};
}

const key = (m: Model<string>) => JSON.stringify([m.provider, m.id, m.api, m.baseUrl]);
const caps = new Map<string, number>();

/** Only the reported cap (not the rejected size) is evidence for this route. */
export function observeInputLimit(model: Model<string>, error: string) {
	const match = /\bprompt too long\s*:?\s*(\d+)\s*>\s*(\d+)\b/i.exec(error);
	const input = Number(match?.[2]);
	if (Number.isSafeInteger(input) && input > 0 && Number(match?.[1]) > input) {
		const id = key(model);
		if (caps.size >= 256 && !caps.has(id)) caps.delete(caps.keys().next().value!);
		caps.set(id, Math.min(input, caps.get(id) ?? Infinity));
	}
}

export function channelCapacity(model: Model<string>, plannedOutput?: number) {
	return {
		tokenBudget: Math.floor(Math.min(model.contextWindow - reservedOutputTokens(model, plannedOutput), caps.get(key(model)) ?? Infinity) - WRAPPER_RESERVE),
		charBudget: channelCapabilities(model).freshInputMaxChars ?? Infinity,
	};
}

/** Shared single/room capacity policy; only callers decide when an on-demand tidy is allowed. */
export function compactionThresholds(model: Model<string>) {
 const capacity = channelCapacity(model);
 const override = Number(process.env.PIA_TIDY_MIN_TOKENS);
 const tidyThreshold = !channelCapabilities(model).supportsSummary ? Infinity
  : override > 0 && Number.isFinite(override) ? override
  : channelCapabilities(model).ownsContext ? Math.floor(capacity.tokenBudget * 0.85)
  : Math.min(150_000, Math.floor(capacity.tokenBudget * 0.7));
 return { ...capacity, tidyThreshold };
}
