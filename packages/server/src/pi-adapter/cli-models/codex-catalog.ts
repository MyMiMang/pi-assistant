import type { CodexModelInfo } from "../../cli-agents/codex-hub.ts";
import type { PiModels } from "../models-registry.ts";

// Pi 的 thinkingLevelMap 只接受标准键；目录按注册表隔离，重新检测整表替换。
const catalogs = new WeakMap<PiModels, Map<string, CodexModelInfo>>();
export function replaceCodexCatalog(models: PiModels, list: CodexModelInfo[]) {
	catalogs.set(models, new Map(list.map(m => [m.id, structuredClone(m)])));
}
export function codexModelMeta(models: PiModels, id: string): Readonly<CodexModelInfo> | undefined {
	return catalogs.get(models)?.get(id);
}
