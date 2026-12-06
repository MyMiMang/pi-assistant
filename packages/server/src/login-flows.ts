/**
 * 把 Pi 的通用登录交互（AuthInteraction：prompt/notify）桥接到 Web UI。
 * 任何 provider 的 API Key / 订阅 OAuth / 设备码登录都走同一条通道，Pi 新增登录方式无需改这里。
 */
import { bus } from "./bus.ts";
import { codexVault, type CodexVault } from "./codex-accounts/vault.ts";
import { uid } from "./db.ts";
import { models } from "./models.ts";
import type { LoginPrompt } from "./pi-adapter/index.ts";

interface Flow {
	id: string;
	providerId: string;
	controller: AbortController;
	waiting: { promptId: string; resolve: (v: string) => void; reject: (e: Error) => void } | null;
	log: Record<string, unknown>[];
	account?: Awaited<ReturnType<CodexVault["withLogin"]>>;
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
	const login = () => models.login(providerId, type, {
			signal: flow.controller.signal,
			prompt: (p: LoginPrompt) =>
				new Promise<string>((resolve, reject) => {
					const promptId = uid("p");
					flow.waiting = { promptId, resolve, reject };
					// secret 类提示的回答不会写入日志/事件
					push({ kind: "prompt", promptId, prompt: p });
				}),
			notify: (e) => push({ kind: "notify", event: e }),
		});
	const runCodexLogin = async (store: CodexVault) => {
		const account = await store.withLogin(login);
		if (!account) throw new Error("未收到 Codex OAuth 凭据");
		flow.account = account;
	};
	Promise.resolve()
		.then(async () => {
			if (codex && vault) await runCodexLogin(vault);
			else await login();
		})
		.then(() => push({ kind: "done", ok: true }))
		.catch((e: unknown) => push({ kind: "done", ok: false, error: codex
			? (flow.controller.signal.aborted ? "已取消" : "Codex OAuth 登录失败")
			: e instanceof Error ? e.message : String(e) }))
		.finally(() => setTimeout(() => flows.delete(flow.id), 60_000).unref());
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
	return true;
}
export const loginLog = (flowId: string) => flows.get(flowId)?.log ?? [];

export function codexLoginStatus(flowId: string) {
	const flow = flows.get(flowId);
	if (!flow || flow.providerId !== "openai-codex") return undefined;
	const terminal = flow.log.find(event => event.kind === "done");
	return { done: !!terminal, ok: terminal?.ok === true, error: terminal?.error, events: flow.log, account: flow.account };
}
