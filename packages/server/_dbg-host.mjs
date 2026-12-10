import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { createAcpChannel } = await import("/Users/dengdeng/Library/Application Support/Pi Assistant/workspace/amwkkv4xgh48/wt-agy-acp/packages/server/src/pi-adapter/cli-models/acp.ts");
const FAKE = "/Users/dengdeng/Library/Application Support/Pi Assistant/workspace/amwkkv4xgh48/wt-agy-acp/packages/server/test/fixtures/fake-agy-acp-lifecycle.mjs";
const dir = mkdtempSync(join(tmpdir(), "dbg-"));
const ch = createAcpChannel(
  { profile: { label: "反重力", toolPrefix: "pia_", args: () => [FAKE, "--trace", join(dir, "t.log")] }, name: "agy-acp", notFound: "x", resumeFailed: /$^/, errorStyle: { label: "反重力", loginCommand: "", notLoggedIn: /$^/ } },
  { dataDir: dir, command: () => process.execPath, commandArgs: () => [], extraEnv: () => ({ FAKE_ACP_REPLY: "A1" }), bridgeBaseUrl: () => "http://127.0.0.1:9" },
);
const model = { id: "claude-sonnet-5-5", name: "m", api: "agy-acp-test", provider: "agy-acp", input: ["text"], reasoning: true };
const stream = ch.streamSimple(model, { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }], systemPrompt: "" }, { sessionId: "c1" });
const evs = [];
for await (const e of stream) evs.push(e.type + ":" + JSON.stringify(e).slice(0, 160));
const res = await stream.result();
console.log("events", evs);
console.log("result", JSON.stringify(res).slice(0, 600));
