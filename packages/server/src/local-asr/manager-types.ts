import type { AsrPlatformProfile } from "./platform.ts";
import type { AsrSourceMeta, AsrWeightFile } from "./manifest.ts";
import type { LicenseDisclosure } from "./license.ts";
import type { PinnedFile } from "../managed-weights/verify.ts";

export type AsrInstallState = "not_installed" | "installing" | "installed" | "failed";
export type AsrInstallPhase = "idle" | "preflight" | "uv" | "venv" | "engine" | "weights" | "verify" | "activate" | "rollback" | "done";
export type AsrRuntimeState = "stopped" | "starting" | "running" | "stopping" | "crashed" | "paused";
/** 安装来源：官方源下载 / 用户自行导入 */
export type AsrInstallSource = "download" | "import";

export interface AsrHealth {
	ok: boolean;
	/** 实测设备（只可能是 cpu） */
	device: string | null;
	/** 已加载模型 id 列表 */
	loaded: string[] | null;
	/** sidecar 实际加载的模型 id（证明选对模型；旧脚本 / 未注册时为 null） */
	modelId?: string | null;
}

export interface AsrPaths {
	root: string;
	env: string;
	envStaging: string;
	envPrev: string;
	python: string;
	uvCache: string;
	/** 权重目录（**我们自己的**，非 HF 共享缓存） */
	weights: string;
	weightsStaging: string;
	logs: string;
	pidFile: string;
	metaFile: string;
	/** 生成的 sidecar 脚本路径（per-model）；旧测试可省略（回退 `root/serve.py`） */
	serve?: string;
}

export interface AsrRunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface AsrChild {
	pid: number | undefined;
	kill(signal?: NodeJS.Signals): boolean;
	onExit(cb: (code: number | null) => void): void;
}

/** 可注入的定时器句柄（测试用假时钟）。 */
export interface AsrTimer {
	cancel(): void;
}

export interface AsrDeps {
	profile(): AsrPlatformProfile;
	physicalCores(): number | null;
	logicalCores(): number | null;
	ensureUv(): Promise<string>;
	uvPath(): string;
	pythonVersion(): string;
	/** 按固定摘要安装引擎 wheel（`--require-hashes`）；平台无摘要时调用方已拒绝，这里不接受未校验的安装。 */
	installEngine(pythonPath: string, requirements: string, opts: { env: Record<string, string>; signal?: AbortSignal }): Promise<void>;
	/**
	 * 共享 runtime 里是否已装好**同一套**引擎（依赖摘要一致 + 解释器在 + 能 `import sherpa_onnx`），
	 * 可以安全复用而不用重建 venv / 重下 ~200MB wheel。不实现（或返回 false）则每次都重建，行为保守。
	 */
	engineReady?(paths: AsrPaths, requirements: string): Promise<boolean>;
	run(cmd: string, args: string[], opts: { env: Record<string, string>; signal?: AbortSignal; timeoutMs?: number }): Promise<AsrRunResult>;
	spawnServe(exe: string, args: string[], opts: { env: Record<string, string> }): AsrChild;
	/** 从**官方源**按固定清单下载权重（清单外文件一律不取）；`pythonPath` = staging venv 解释器 */
	downloadWeights(files: AsrWeightFile[], p: (received: number, total: number | null) => void, signal: AbortSignal, env: Record<string, string>, pythonPath: string, opts: { repo: string; revision: string; modelId: string }): Promise<void>;
	/** 下载完成后按固定清单校验（大小 + SHA256 + 路径安全 + 运行族规则），不通过绝不 activate */
	verifyWeights(files: AsrWeightFile[], signal: AbortSignal, opts?: { assertManifest?: (files: PinnedFile[]) => string[]; modelId?: string }): Promise<void>;
	/** 用户自行导入：canonical 校验 + 只从给定目录复制清单内文件到 staging（不读敏感文件） */
	importWeights(sourceDir: string, files: AsrWeightFile[], signal: AbortSignal, modelId?: string): Promise<{ copied: number; bytes: number }>;
	findFreePort(): Promise<number>;
	health(port: number, token: string, signal?: AbortSignal): Promise<AsrHealth>;
	activate(paths: AsrPaths, meta: { source: AsrInstallSource; engineVersion: string; revision: string; modelId: string; runner: string; fileRoles: Record<string, string>; sampleRate: number; maxAudioBytes: number; engineRequirements: string }): Promise<void>;
	rollback(paths: AsrPaths): Promise<void>;
	uninstall(paths: AsrPaths, modelId?: string): Promise<void>;
	randomToken(): string;
	paths(modelId?: string): AsrPaths;
		registerAsr(info: { provider: string; modelId: string; protocol: string; baseUrl: string; token: string; sampleRate: number; languages?: string[] }): void;
	unregisterAsr(provider: string): void;
	recordPid(pid: number | null): void;
	now(): number;
	setTimer(fn: () => void, ms: number): AsrTimer;
	isInstalled(modelId?: string): boolean;
	log(line: string): void;
}

export interface AsrStatus {
	platform: AsrPlatformProfile;
	license: LicenseDisclosure;
	install: { state: AsrInstallState; phase: AsrInstallPhase; received: number; total: number | null; error: string | null; installedAt: number | null; source: AsrInstallSource | null };
	runtime: { state: AsrRuntimeState; pid: number | null; port: number | null; host: string; restarts: number; lastError: string | null };
	health: AsrHealth | null;
	configured: boolean;
	registered: { provider: string; modelId: string; protocol: string } | null;
	idle: { seconds: number; lastActiveAt: number | null; active: number; leases: number; unloads: number; paused: boolean };
	source: AsrSourceMeta;
	model: { id: string; bytes: number; sampleRate: number; channels: number; languages: string[]; punctuation: boolean; threadCap: number };
	/** 明确的边界声明（界面「?」显示）：未在本机实测，不给性能承诺 */
	notes: string[];
}

export interface AsrRegisterIds {
	provider: string;
	modelId: string;
	protocol: string;
}

/** 安装请求参数。 */
export interface AsrInstallOptions {
	source: AsrInstallSource;
	acceptLicense?: string | null;
	/** source=import 时的用户目录（canonical 校验在 deps 内做） */
	importDir?: string;
	signal?: AbortSignal;
}

/** 推理租约：adapter 用 beginInference() 拿到，end() 时释放（必须 finally 调用）。 */
export interface InferenceLease {
	signal: AbortSignal;
	end(): void;
}
