import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";
import type { createAgyQuotaService } from "../cli-agents/agy-quota.ts";
import { createAgyQuotaAdapter } from "./agy-adapter.ts";
import { createCodexQuotaService, type CodexQuotaRuntime } from "./codex.ts";
import { readPassiveQuota } from "./passive.ts";

/** 单一装配点；不启动进程，实际查询时才访问对应已有渠道。 */
export function createProviderQuotaService(options: { agy: Pick<ReturnType<typeof createAgyQuotaService>, "get" | "refresh">; codex: CodexQuotaRuntime }) {
	const codex = createCodexQuotaService(options.codex);
	const agy = createAgyQuotaAdapter(options.agy);
	return {
		async read(provider: string, model?: string, refresh = false, signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			signal?.throwIfAborted();
			if (provider === "codex") return codex.get({ modelId: model, refresh });
			if (provider === "antigravity") return agy(model, refresh, signal);
			if (["openai-codex", "anthropic", "claude-code"].includes(provider)) return readPassiveQuota(provider);
			return { provider, mode: "unsupported", status: "unavailable", fetchedAt: null, cached: false, windows: [] };
		},
		dispose() { codex.dispose(); },
	};
}
