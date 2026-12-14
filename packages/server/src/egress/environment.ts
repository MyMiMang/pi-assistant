/** 固定代理共用出网环境：清掉宿主代理变量，只指向本地桥；回环直连。 */
export function egressEnv(bridgeUrl: string, baseEnv: Record<string, string | undefined> = process.env, timezone?: string) {
	const env: Record<string, string | undefined> = { ...baseEnv };
	for (const key of Object.keys(env)) if (/^(?:http|https|all|no)_proxy$/i.test(key)) delete env[key];
	// 大小写各写一份，Node/undici/curl 都能识别。
	for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) env[key] = bridgeUrl;
	for (const key of ["NO_PROXY", "no_proxy"]) env[key] = "127.0.0.1,localhost,::1";
	if (timezone) { env.TZ = timezone; env.LANG = "en_US.UTF-8"; env.LC_ALL = "en_US.UTF-8"; }
	return env as Record<string, string>;
}
