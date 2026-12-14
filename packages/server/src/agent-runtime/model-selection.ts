/** 读取助理模型与思考档、校验精确选择；不持有会话或排队状态。 */
import { type AgentRow, getAgent } from "./rows.ts";
import type { AgentSession } from "../pi-adapter/index.ts";
import { isExtendedThinkingLevel } from "@pi-assistant/shared";
import { sendIntentOf, type ThinkingIntent } from "../pi-adapter/send-intent.ts";
import { cliServiceFor, cliModelError, resolveCliModel } from "../cli-services.ts";
import { agySelectionError, legacyAgySelection } from "../pi-adapter/cli-models/antigravity.ts";
import { customProviders, defaultModel, defaultModelSetting, defaultThinking, defaultThinkingSetting, models } from "../models.ts";

export class AgentModelSelection {
	constructor(readonly id: string) {}
	thinkingFor(a: AgentRow) {
		const m = this.modelFor(a);
		const legacy = this.legacyAgyFor(a);
		return legacy?.effort ?? (m ? models.clampThinking(m.provider, m.id, a.thinking ?? defaultThinking()) : "off");
	}

	/** 旧目录猜出的档位不再有效时拦住本次发送；保留原选择，不替用户换档。 */
	protected outdatedThinkingError() {
		const a = getAgent(this.id);
		if (!a?.thinking_explicit || !a.thinking) return;
		const pick = this.modelFor(a);
		if (!pick) return;
		const provider = customProviders?.list().find((p) => p.id === pick.provider);
		const model = provider?.models.find((m) => m.id === pick.id);
		const selected = a.thinking;
		if (!model?.thinkingLevelSource || model.thinkingLevelSource === "user" || typeof model.thinkingLevelMap?.[selected] !== "string" || models.supportedThinking(pick.provider, pick.id).includes(selected)) return;
		return `原选的「${selected}」思考档仅来自旧目录推导，当前渠道未确认。请重新选择思考档位；本次未发送。`;
	}

	protected setSendThinking(s: AgentSession, a: AgentRow) {
		const legacy = this.legacyAgyFor(a);
		if (legacy) { sendIntentOf(s)?.setThinking({ kind: "manual", level: legacy.effort! }); return; }
		const manual = a.thinking && (a.thinking_explicit || s.model?.provider === "antigravity");
		const inherited = defaultThinkingSetting();
		const intent: ThinkingIntent = manual && a.thinking ? { kind: a.thinking === "off" ? "off" : "manual", level: a.thinking }
			: !a.thinking && inherited ? { kind: "default", level: inherited } : { kind: "unset" };
		const selected = a.thinking ?? inherited;
		if (s.model && selected && (s.model.provider === "codex" || isExtendedThinkingLevel(selected))) {
			sendIntentOf(s)?.setThinking({ kind: manual ? "manual" : "default", level: models.clampThinking(s.model.provider, s.model.id, selected) });
		} else sendIntentOf(s)?.setThinking(intent);
	}

	protected configuredModelFor(a: AgentRow) {
		return a.model_provider && a.model_id ? { provider: a.model_provider, id: a.model_id } : null;
	}

	legacyAgyFor(a: AgentRow) {
		const pick = this.configuredModelFor(a) ?? defaultModelSetting();
		return pick?.provider === "antigravity" ? legacyAgySelection(models, pick.id) : undefined;
	}

	modelSelectionFor(a: AgentRow) {
		const configured = this.configuredModelFor(a);
		const inherited = configured ? null : defaultModelSetting();
		const pick = configured ?? (inherited?.provider === "antigravity" ? inherited : null);
		const legacy = this.legacyAgyFor(a);
		if (legacy && (!a.thinking || a.thinking === legacy.effort)) return { model: { provider: "antigravity", id: legacy.familyId }, usesDefault: !configured };
		if (pick && (cliServiceFor(pick.provider) || models.getModel(pick.provider, pick.id))) return { model: pick, usesDefault: !configured };
		return { model: defaultModel(), usesDefault: true };
	}

	modelFor(a: AgentRow) { return this.modelSelectionFor(a).model; }

	protected exactAgyError() {
		const a = getAgent(this.id);
		const pick = a && (this.configuredModelFor(a) ?? defaultModelSetting());
		if (pick?.provider !== "antigravity") return;
		const legacy = legacyAgySelection(models, pick.id);
		return agySelectionError(models, pick.id, a?.thinking ?? (legacy ? undefined : defaultThinkingSetting() ?? undefined));
	}

	async resolveModel(a: AgentRow) {
		const pick = this.modelFor(a);
		if (pick) await resolveCliModel(models, pick).catch((error) => {
			if (this.modelFor(a)?.id === pick.id) throw error;
		});
		return this.modelFor(a);
	}

	protected unavailableModel() {
		return cliModelError(getAgent(this.id)?.model_provider) ?? "还没有可用的模型。请先在「设置 › 模型与渠道」里登录一个模型服务并选择默认模型。";
	}
}
