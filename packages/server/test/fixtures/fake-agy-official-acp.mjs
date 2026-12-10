#!/usr/bin/env node
// 官方 CLI 替身：只在 --mode 指定时按需返回不同结果，用于登录探测回归。
import { createInterface } from "node:readline";
const mode = process.env.FAKE_AGY_MODE ?? "ok";
if (process.argv.includes("--login")) {
	// 可控登录窗口：用来验证两个入口互斥期间的忙态（0 秒即立即成功）。
	const sleepMs = Number(process.env.FAKE_AGY_LOGIN_SLEEP ?? 0);
	if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
	// 模拟官方在私有 HOME 里写自己的凭据文件；Pi 不应读取或复制它。
	const { writeFileSync, mkdirSync } = await import("node:fs");
	const home = process.env.HOME;
	mkdirSync(`${home}/.config/antigravity`, { recursive: true });
	writeFileSync(`${home}/.config/antigravity/token.json`, JSON.stringify({ refresh_token: "FAKE-OFFICIAL-SECRET" }), { mode: 0o600 });
	process.exit(0);
}
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
rl.on("line", (line) => {
	let msg;
	try { msg = JSON.parse(line); } catch { return; }
	if (msg.method === "initialize") {
		if (mode === "handshake_fail") { process.stderr.write("boom: not an acp server\n"); process.exit(3); }
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
		return;
	}
	if (msg.method === "session/new") {
		if (mode === "auth") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
		if (mode === "entitlement") return send({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "User location is not supported" } });
		if (mode === "empty") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
		if (mode === "no_session") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "" } });
		if (mode === "wrong_id") return send({ jsonrpc: "2.0", id: 99, result: { sessionId: "s-1" } });
		return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	}
});
