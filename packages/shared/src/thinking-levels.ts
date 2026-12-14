/** Pi 只接收标准档；原生命令行可在模型目录里另行声明扩展档。 */
export const PI_THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVEL_ORDER)[number];
export const EXTENDED_THINKING_LEVELS = ["ultra", "persistent"] as const;
export const THINKING_LEVEL_ORDER = [...PI_THINKING_LEVEL_ORDER, ...EXTENDED_THINKING_LEVELS] as const;
export type ThinkingLevel = (typeof THINKING_LEVEL_ORDER)[number];

export const isPiThinkingLevel = (v: unknown): v is PiThinkingLevel => typeof v === "string" && (PI_THINKING_LEVEL_ORDER as readonly string[]).includes(v);
export const isExtendedThinkingLevel = (v: unknown): v is (typeof EXTENDED_THINKING_LEVELS)[number] => typeof v === "string" && (EXTENDED_THINKING_LEVELS as readonly string[]).includes(v);
export const isThinkingLevel = (v: unknown): v is ThinkingLevel => isPiThinkingLevel(v) || isExtendedThinkingLevel(v);
export const toPiThinkingLevel = (level: string): PiThinkingLevel => isPiThinkingLevel(level) ? level : isExtendedThinkingLevel(level) ? "max" : "off";

/**
 * 一组模型支持档位的**并集**，按 Pi 档位顺序去重。
 *
 * 用在「一个设置可能落到多个候选模型」的场景（尤其是子代理默认档位：候选池里最终用哪个模型是派活时按任务挑的）：
 * 只要有一个候选支持某档就保留它，**绝不取整池的最低共同集合**——那会把部分模型支持的 xhigh / max 裁掉，
 * 用户就会看到「档位不全」。
 *
 * 真正落到某个模型时，由服务端 `clampThinkingLevel` 按该模型收敛；不支持就合法降级并在界面说明原因，
 * 而不是在这里提前把用户的选择吞掉。
 */
export function thinkingLevelsUnion(perModel: readonly (readonly string[] | undefined | null)[]): ThinkingLevel[] {
	const set = new Set<string>();
	for (const levels of perModel) for (const l of levels ?? []) if (isThinkingLevel(l)) set.add(l);
	return THINKING_LEVEL_ORDER.filter((l) => set.has(l));
}

/** 带档位元数据的模型（界面用 ModelEntry、服务端用模型目录条目都能结构化匹配）。 */
export interface ThinkingCapableModel {
	provider: string;
	id: string;
	/** Pi 对**这一个模型**给出的可用档位（`getSupportedThinkingLevels`） */
	thinking?: readonly string[] | null;
}

/**
 * 选中的一组模型（`refs`）在目录 `all` 里支持档位的并集。
 * `refs` 只有一个模型时就是该模型的档位；空 `refs`（模型还没选中）返回空数组。
 * 子代理默认档位用候选池的全部模型作为 `refs`，因此保留任何候选支持的档位（含 xhigh / max）。
 */
export function thinkingLevelsFor(all: readonly ThinkingCapableModel[], refs: readonly { provider: string; id: string }[]): ThinkingLevel[] {
	const byKey = new Map(all.map((m) => [`${m.provider}/${m.id}`, m.thinking]));
	return thinkingLevelsUnion(refs.map((r) => byKey.get(`${r.provider}/${r.id}`)));
}
