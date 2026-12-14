import type { AsrPaths } from "./manager-types.ts";
import { ASR_DEFAULT_IDLE_SECONDS, ASR_MAX_IDLE_SECONDS, ASR_MIN_IDLE_SECONDS } from "./manifest.ts";

const MAX_BACKOFF_MS = 30_000;
export function baseEnv(paths: AsrPaths): Record<string, string> {
	return {
		HOME: paths.root,
		UV_CACHE_DIR: paths.uvCache,
		UV_PYTHON_INSTALL_DIR: paths.python,
		PYTHONNOUSERSITE: "1",
		PIP_DISABLE_PIP_VERSION_CHECK: "1",
		PYTHONPATH: "",
		VIRTUAL_ENV: "",
	};
}
export function envPython(env: string): string {
	return envBin(env, process.platform === "win32" ? "python.exe" : "python");
}
export function envBin(env: string, name: string): string {
	return process.platform === "win32" ? `${env}\\Scripts\\${name}` : `${env}/bin/${name}`;
}
export function entryScript(paths: AsrPaths): string {
	return paths.serve ?? `${paths.root}/serve.py`;
}

export function clampIdle(n: number): number {
	if (!Number.isFinite(n)) return ASR_DEFAULT_IDLE_SECONDS;
	return Math.max(ASR_MIN_IDLE_SECONDS, Math.min(ASR_MAX_IDLE_SECONDS, Math.floor(n)));
}

/** 有界指数退避：1s、2s、4s… 封顶 30s。 */
export function backoffMs(failures: number): number {
	const n = Math.max(1, failures);
	return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (n - 1));
}

/** 错误脱敏：去掉可能的 token（Bearer …）与长十六进制串，绝不把密钥写进状态 / 日志。 */
export function sanitizeError(e: unknown): string {
	const raw = e instanceof Error ? e.message : String(e);
	const noToken = raw.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***").replace(/\b[a-f0-9]{32,}\b/gi, "***");
	return noToken.slice(0, 400);
}
