/** 登录脚本的启动方式：与 terminal-auth 既有的 launch 依赖同形，由调用方自行 spawn。 */
export type AgyLoginLaunch = (script: string) => { command: string; args: string[] };

let override: AgyLoginLaunch | undefined;

/** 仅供测试装配（预载模块）注入无头启动器；生产不调用，也没有环境变量或 HTTP 入口。 */
export function setAgyLoginLaunchForTests(fn: AgyLoginLaunch | undefined): void {
	override = fn;
}

export function agyLoginLaunch(): AgyLoginLaunch | undefined {
	return override;
}
