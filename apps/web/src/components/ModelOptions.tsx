/** 模型显示统一用“服务名 / 模型名”（自定义服务显示用户起的名字，不显示内部 id） */
export interface LabeledModel {
	provider: string;
	providerName?: string;
	id: string;
	name?: string;
}
export const modelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
export const providerLabel = (m: { provider: string; providerName?: string }) => m.providerName || m.provider;
export const modelLabel = (m: LabeledModel) => `${providerLabel(m)} / ${m.name || m.id}`;
