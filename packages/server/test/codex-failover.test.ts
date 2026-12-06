import "./setup.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { CodexVault } from "../src/codex-accounts/vault.ts";
import { activeCodexHome, setActiveCodexAccount } from "../src/codex-accounts/cli-sync.ts";
import { config } from "../src/config.ts";
import { bus } from "../src/bus.ts";
import { installCodexFailover } from "../src/pi-adapter/codex-failover.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";

type Stream = AgentSession["agent"]["streamFunction"];
async function fixture(t: TestContext, provider: "openai-codex" | "codex", errors: (attempt: number) => string | undefined, partial = false) {
	const dataDir = mkdtempSync(join(config.dataDir, "failover-"));
	t.after(() => setActiveCodexAccount(dataDir, null));
	let switches = 0;
	const store = memoryCredentialStore();
	const vault = new CodexVault({ dataDir, store, beforeSwitch: async () => { switches++; } });
	vault.setAutoFailover(true);
	await vault.importAccounts({ content: JSON.stringify(["a", "b"].map(account_id => ({ account_id, access_token: `access-${account_id}`, refresh_token: `refresh-${account_id}` }))) });
	const calls: { home: string; apiKey: string | undefined; account: string | null }[] = [];
	let credentialReads = 0;
	const getApiKey = async () => {
		credentialReads++;
		const credential = await vault.credentials.read("openai-codex");
		return credential?.type === "oauth" ? credential.access : undefined;
	};
	const originalErrors: AssistantMessageEvent[] = [];
	const agent = {
		getApiKey,
		streamFunction: (model, _context, options) => {
			calls.push({ home: activeCodexHome(dataDir), apiKey: options?.apiKey, account: vault.snapshot().activeId });
			const errorMessage = errors(calls.length);
			const message: AssistantMessage = {
				role: "assistant", provider, api: model.api, model: model.id, timestamp: Date.now(), content: [], stopReason: "stop",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			if (partial) stream.push({ type: "text_delta", delta: "partial", contentIndex: 0, partial: message });
			if (errorMessage) {
				const error = { type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage } } as const;
				originalErrors.push(error);
				stream.push(error);
			} else stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	} satisfies { getApiKey: () => Promise<string | undefined>; streamFunction: Stream };
	const session = { agent } as unknown as Pick<AgentSession, "agent">;
	installCodexFailover(session, () => vault);
	const run = async () => {
		const events: AssistantMessageEvent[] = [];
		const model = { provider, api: "openai-codex-responses", id: "fixture" } as Parameters<Stream>[0];
		const options = provider === "openai-codex" ? { apiKey: await getApiKey() } : undefined;
		for await (const event of await session.agent.streamFunction(model, normalizeContext({ messages: [] }), options)) events.push(event);
		return events;
	};
	return { vault, calls, run, originalErrors, switches: () => switches, credentialReads: () => credentialReads };
}

for (const provider of ["openai-codex", "codex"] as const) {
	test(`${provider}: retries early rate limit and emits one start`, async t => {
		const f = await fixture(t, provider, i => i === 1 ? "429 usage_limit_reached" : undefined);
		const changes: string[] = [];
		t.after(bus.on(e => changes.push(e.type)));
		assert.deepEqual((await f.run()).map(e => e.type), ["start", "done"]);
		assert.equal(f.switches(), 2);
		assert.notEqual(f.calls[0].home, f.calls[1].home);
		assert.notEqual(f.calls[0].account, f.calls[1].account);
		assert.deepEqual(f.calls.map(c => c.apiKey), provider === "codex" ? [undefined, undefined] : ["access-a", "access-b"]);
		assert.equal(f.credentialReads(), provider === "codex" ? 0 : 2);
		assert.ok(changes.includes("codex-accounts.changed"));
		assert.ok(changes.includes("settings.changed"));
	});
}

test("passes context overflow through unchanged, including start", async t => {
	const f = await fixture(t, "openai-codex", () => "context overflow");
	const events = await f.run();
	assert.deepEqual(events.map(e => e.type), ["start", "error"]);
	assert.equal(events[1], f.originalErrors[0]);
	assert.equal(f.calls.length, 1);
});

test("does not replay after output or when failover is disabled", async t => {
	const partial = await fixture(t, "codex", () => "429", true);
	assert.deepEqual((await partial.run()).map(e => e.type), ["start", "text_delta", "error"]);
	assert.equal(partial.calls.length, 1);
	const disabled = await fixture(t, "codex", () => "429");
	disabled.vault.setAutoFailover(false);
	assert.deepEqual((await disabled.run()).map(e => e.type), ["start", "error"]);
	assert.equal(disabled.calls.length, 1);
});

test("concurrent rate limits use the same replacement account", async t => {
	const f = await fixture(t, "codex", i => i <= 2 ? "429" : undefined);
	const results = await Promise.all([f.run(), f.run()]);
	assert.deepEqual(results.map(events => events.map(e => e.type)), [["start", "done"], ["start", "done"]]);
	assert.equal(f.calls.length, 4);
	assert.equal(f.calls[2].account, f.calls[3].account);
	assert.equal(f.switches(), 2);
});

test("marks 401 invalid and stops after exhausting eligible accounts", async t => {
	const f = await fixture(t, "openai-codex", i => i === 1 ? "401 unauthorized" : "429");
	const events = await f.run();
	assert.deepEqual(events.map(e => e.type), ["start", "error"]);
	if (events[1].type !== "error") assert.fail("expected terminal error");
	assert.match(events[1].error.errorMessage ?? "", /没有可重试的账号/);
	assert.equal(f.calls.length, 2);
	assert.deepEqual(f.vault.snapshot().accounts.map(a => a.status), ["invalid", "cooldown"]);
});
