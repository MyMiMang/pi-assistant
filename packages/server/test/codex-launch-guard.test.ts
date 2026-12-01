import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { config } from "../src/config.ts";
import { createCodexChannel } from "../src/pi-adapter/cli-models/codex.ts";
import { makeSyncEntry, SyncStore } from "../src/pi-adapter/cli-models/sync-map.ts";

const model: Model<Api> = { id: "synthetic", api: "codex-app-server", provider: "codex", name: "synthetic", baseUrl: "codex://local", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };
const anchor = { role: "user" as const, content: "retained", timestamp: 1 };
const user = { role: "user" as const, content: "recovered input", timestamp: 2 };
const tools = [{ name: "echo", description: "synthetic", parameters: { type: "object", properties: {} } }];

for (const delay of ["thread/start", "thread/resume", "turn transport"] as const) {
	for (const revoke of ["selection", "ABA", "stop"] as const) test(`${delay}: ${revoke} 不发送恢复正文，释放空线程`, { timeout: 5000 }, async () => {
		const store = new SyncStore(null);
		let atGate!: () => void, release!: () => void;
		const reached = new Promise<void>(resolve => { atGate = resolve; });
		const gate = new Promise<void>(resolve => { release = resolve; });
		const selection = new AbortController(), stop = new AbortController();
		let current = selection;
		const received: string[] = [];
		const loaded = new Set<string>();
		let listeners = 0, active = false;
		const hub = {
			isLoaded: (id: string) => loaded.has(id), markLoaded: (id: string) => loaded.add(id), forgetLoaded: (id: string) => loaded.delete(id),
			setActive: (_id: string, value: boolean) => { active = value; }, dispose() {}, respond() {},
			subscribe() { listeners++; return () => { listeners--; }; },
			async request(method: string, _params: unknown, _timeout?: number, beforeSend?: () => void) {
				if (delay === "turn transport" && method === "turn/start") { atGate(); await gate; }
				beforeSend?.();
				received.push(method);
				if (method === delay) { atGate(); await gate; }
				return { thread: { id: "synthetic-thread" }, turn: { id: "unexpected-turn" } };
			},
		};
		const options: SimpleStreamOptions & { piaContextRecovery: object; piaModelSelection: AbortSignal } = { sessionId: "synthetic-session", signal: stop.signal, piaContextRecovery: {}, piaModelSelection: current.signal };
		const channel = createCodexChannel({ dataDir: config.dataDir, store, hub: hub as never });
		try {
			const context = normalizeContext({ messages: [anchor, user], tools });
			if (delay === "thread/resume") {
				// 第一次请求同样的公开工具定义，只截获线程指纹，不启动 CLI。
				const { toolsPromptComposite, toolDefOf } = await import("../src/pi-adapter/cli-models/convert.ts");
				store.set(options.sessionId!, makeSyncEntry("synthetic-thread", JSON.stringify([toolsPromptComposite(model.id, tools.map(toolDefOf), undefined), 'read-only']), [], anchor));
			}
			const stream = channel.streamSimple(model, context, options);
			await reached;
			if (revoke === "stop") stop.abort();
			else {
				current.abort(new Error("synthetic selection changed"));
				if (revoke === "ABA") { current = new AbortController(); assert.equal(current.signal.aborted, false); }
			}
			release();
			for await (const _ of stream) { /* drain */ }
			assert.deepEqual(received, [delay === "thread/resume" ? "thread/resume" : "thread/start", "thread/unsubscribe"]);
			assert.equal(active, false);
			assert.equal(listeners, 0);
			assert.equal(loaded.size, 0);
		} finally { release(); channel.disposeAll(); }
	});
}
