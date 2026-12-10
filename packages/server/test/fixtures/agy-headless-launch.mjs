// 测试装配预载：把官方登录脚本的启动方式换成无头执行（不开终端、不调 osascript/open）。
// 只由 temp-server 的显式 preload 选项加载；生产没有对应入口。
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setAgyLoginLaunchForTests } from "../../src/cli-agents/agy-login-hook.ts";

const home = process.env.HOME ?? "/tmp";
// 预载生效即落标记：测试在发登录请求前必须看到它，否则直接失败（fail-closed）。
writeFileSync(join(home, "agy-preload-ready"), "1");
setAgyLoginLaunchForTests((script) => {
	appendFileSync(join(home, "agy-launch-hook.log"), `${JSON.stringify({ command: "/bin/sh" })}\n`);
	return { command: "/bin/sh", args: [script] };
});
