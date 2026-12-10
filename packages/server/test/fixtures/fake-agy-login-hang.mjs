#!/usr/bin/env node
// 假 agy：检测/模型正常；登录挂起不退出，用于双入口互斥测试（无副作用）。
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const log = process.env.FAKE_AGY_LOG;
const note = (m) => { if (log) appendFileSync(log, `${m}\n`); };
if (args[0] === "--version") { console.log("1.5.3"); process.exit(0); }
if (args[0] === "models") { note("models"); console.log("Gemini"); process.exit(0); }
if (args.includes("acp") || args.includes("login")) { note("login-start"); process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000); }
else process.exit(0);
