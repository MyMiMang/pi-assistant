/**
 * 把 Pi 的通用登录交互（AuthInteraction：prompt/notify）桥接到 Web UI。
 * 任何 provider 的 API Key / 订阅 OAuth / 设备码登录都走同一条通道，Pi 新增登录方式无需改这里。
 */
import { bus } from "./bus.ts";
import { codexVault, type CodexVault } from "./codex-accounts/vault.ts";
import { uid } from "./db.ts";
import { models } from "./models.ts";
import { CodexOAuthError, runCodexOAuthLogin } from "./codex-accounts/oauth.ts";
import type { LoginInteraction } from "./pi-adapter/index.ts";

interface Flow {
	id: string;
	providerId: string;
	controller: AbortController;
	waiting: { promptId: string; resolve: (v: string) => void; reject: (e: Error) => void } | null;
	log: Record<string, unknown>[];
	account?: Awaited<ReturnType<CodexVault["acceptLogin"]>>;
}
const flows = new Map<string, Flow>();

export const isCodexLogin = (flowId: string) => flows.get(flowId)?.providerId === "openai-codex";

export function startLogin(providerId: string, type: "api_key" | "oauth", vault = codexVault) {
	const codex = providerId === "openai-codex";
	if (codex && (type !== "oauth" || !vault)) throw new Error("Codex OAuth 登录不可用");
	const flow: Flow = { id: uid("login"), providerId, controller: new AbortController(), waiting: null, log: [] };
	flows.set(flow.id, flow);
	const push = (ev: Record<string, unknown>) => {
		flow.log.push(ev);
		bus.emit({ type: "login.event", flowId: flow.id, providerId, event: ev });
	};
	const interaction: LoginInteraction = {
		signal: flow.controller.signal,
		prompt: p => new Promise<string>((resolve, reject) => {
			const promptId = uid("p");
			flow.waiting = { promptId, resolve, reject };
			// 回答（包括回调地址、授权码）绝不写入日志/事件。
			push({ kind: "prompt", promptId, prompt: p });
		}),
		notify: event => push({ kind: "notify", event }),
	};
	Promise.resolve()
		.then(async () => {
			flow.controller.signal.throwIfAborted();
			if (codex && vault) {
				const credential = await runCodexOAuthLogin(interaction, { transport: vault.oauthTransport });
				flow.waiting = null;
				flow.account = await vault.acceptLogin(credential, flow.controller.signal);
			} else await models.login(providerId, type, interaction);
		})
		.then(() => push({ kind: "done", ok: true }))
		.catch((e: unknown) => push({ kind: "done", ok: false, error: codex
			? (flow.controller.signal.aborted ? "已取消" : e instanceof CodexOAuthError ? e.message : "Codex OAuth 登录失败")
			: e instanceof Error ? e.message : String(e) }))
		.finally(() => {
			flow.waiting = null;
			setTimeout(() => flows.delete(flow.id), 60_000).unref();
		});
	return flow.id;
}

export function answerLogin(flowId: string, promptId: string, value: string) {
	const f = flows.get(flowId);
	if (!f?.waiting || f.waiting.promptId !== promptId) return false;
	const w = f.waiting;
	f.waiting = null;
	w.resolve(value);
	return true;
}
export function cancelLogin(flowId: string) {
	const f = flows.get(flowId);
	if (!f) return false;
	f.controller.abort();
	f.waiting?.reject(new Error("已取消"));
	f.waiting = null;
	return true;
}
export const loginLog = (flowId: string) => flows.get(flowId)?.log ?? [];

export function codexLoginStatus(flowId: string) {
	const flow = flows.get(flowId);
	if (!flow || flow.providerId !== "openai-codex") return undefined;
	const terminal = flow.log.find(event => event.kind === "done");
	return { done: !!terminal, ok: terminal?.ok === true, error: terminal?.error, events: flow.log, account: flow.account };
}
