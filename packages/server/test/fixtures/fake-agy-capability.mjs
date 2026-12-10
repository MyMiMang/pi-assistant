#!/usr/bin/env node
// 只用于入口门禁回归：--help 决定是否声称支持 acp；任何旧 CLI 调用都会落一个标记文件
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE ?? "no-acp";
const marker = process.env.FAKE_AGY_MARKER;
if (marker && args[0] !== "--help") appendFileSync(marker, `${args.join(" ")}\n`);
if (args[0] === "--help") {
	process.stdout.write(mode === "acp" ? "Usage: agy <command>\n  acp   start ACP server\n" : "Usage: agy <command>\n  models  list models\n");
	process.exit(0);
}
if (args[0] === "acp") {
	// 握手失败：不输出任何 JSON-RPC 响应，直接退出
	process.exit(9);
}
writeFileSync(marker ? `${marker}.legacy` : "/dev/null", "legacy");
process.exit(0);
