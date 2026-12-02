/** 记忆 LLM 候选纯逻辑：明确生图能力/型号才排除，用户已选项保留，自动挑选不继承此豁免。 */
type ModelRef = { provider: string; id: string };
export type MemoryModel = ModelRef & { capabilities?: readonly string[] };
type ProviderMeta = { id: string; models: { id: string; capabilities?: readonly string[] }[] };
const IMAGE_ID = /^(?:gpt-image|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|ideogram|kolors|cogview|wanx|recraft|seedream|jimeng)(?:[-._/\d]|$)/i;
const IMAGE_SUFFIX = /-image(?:-gen(?:eration)?)?$/i;
const key = (m: ModelRef) => JSON.stringify([m.provider, m.id]);

export function filterMemoryModels<T extends MemoryModel>(models: T[], custom: ProviderMeta[] = [], selected: ModelRef[] = []): (T & MemoryModel)[] {
	const caps = new Map(custom.flatMap((p) => p.models.map((m) => [key({ provider: p.id, id: m.id }), m.capabilities] as const)));
	const keep = new Set(selected.map(key));
	return models.map((m) => {
		const capabilities = caps.get(key(m)) ?? m.capabilities;
		return capabilities ? { ...m, capabilities: [...capabilities] } : m;
	}).filter((m) => {
		if (keep.has(key(m)) || m.capabilities?.includes("chat")) return true;
		if (m.capabilities?.includes("image")) return false;
		return !IMAGE_ID.test(m.id) && !IMAGE_SUFFIX.test(m.id);
	});
}
