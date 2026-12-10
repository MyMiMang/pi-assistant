// 预载护栏：任何没有显式注入无头启动器的测试都不得打开真实 macOS Terminal。
// 由 temp-server 无条件排在 preload 链最前面；需要无头登录的用例随后覆盖它。
import { setAgyLoginLaunchForTests } from "../../packages/server/src/cli-agents/agy-login-hook.ts";

setAgyLoginLaunchForTests(() => {
	throw new Error("[test-guard] 禁止在测试中打开真实终端：请显式注入无头登录启动器");
});
