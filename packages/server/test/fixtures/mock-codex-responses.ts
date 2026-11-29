/** Local-only Codex login protocol fixture: real Pi encoder, synthetic auth, no upstream I/O. */
import { createServer } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { PiModels } from "../../src/pi-adapter/index.ts";

export const codexFixtureToken = () => ["fixture", Buffer.from(JSON.stringify({
	"https://api.openai.com/auth": { chatgpt_account_id: "offline-test-account" },
})).toString("base64url"), "fixture"].join(".");
export const codexFixtureCredentials = () => ({ "openai-codex": { type: "oauth" as const, access: codexFixtureToken(), refresh: "fixture", expires: Date.now() + 3600_000 } });

export async function registerMockCodex(models: PiModels, url: string) {
	if (new URL(url).hostname !== "127.0.0.1") throw new Error("Codex fixture must use loopback");
	models.registerProvider("openai-codex", { api: "openai-codex-responses", baseUrl: url,
		models: [{ id: "gpt-6-astra", name: "Codex 登录（本地测试）", reasoning: false, input: ["text"], contextWindow: 150_000, maxTokens: 32_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple: (model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions) => {
			if (model.baseUrl !== url) throw new Error("Unexpected Codex fixture route");
			return streamSimple(model, context, { ...options, transport: "sse", fetch: (input, init) => {
				if (new URL(String(input)).origin !== new URL(url).origin) throw new Error("Fixture forbids upstream I/O");
				return fetch(input, init);
			} });
		},
	});
	await models.runtime.refresh({ allowNetwork: false });
}

export function responsesEventStream(text: string, model: string) {
	const item = { type: "message", id: "msg1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
	const response = { id: "r1", model, status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
	return [{ type: "response.created", response: { id: "r1" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

export type CodexRequest = { model: string; input: unknown[]; tools?: unknown[]; max_output_tokens?: number; [key: string]: unknown };
export async function startMockCodex(reply: (body: CodexRequest) => string | Promise<string>) {
	const seen: CodexRequest[] = [];
	const server = createServer(async (req, res) => {
		try {
			if (req.method !== "POST" || req.url !== "/codex/responses" || req.headers.authorization !== `Bearer ${codexFixtureToken()}`) {
				res.writeHead(400); res.end("unexpected fixture request"); return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const raw = Buffer.concat(chunks);
			const body = JSON.parse((req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw).toString()) as CodexRequest;
			seen.push(body);
			const text = await reply(body);
			if (res.destroyed) return;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(responsesEventStream(text, body.model));
		} catch (error) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
		}
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen,
		close: () => { server.closeAllConnections(); server.close(); } };
}
