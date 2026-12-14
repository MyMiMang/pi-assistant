/**
 * 「本机命令行模型渠道」的通用服务：启动注册、检测、重新检测（装好后就地注册）、退出清理（方案 docs/design/cli-models.md §4.5）。
 * claude / codex / 以后的 agy 各给一份 `CliChannelAdapter`（见 `cli-services.ts`），流程只在这里写一份。
 *
 * 找得到命令才注册；Mock 模式和单测默认不注册（不因为开发机装了就改变模型列表），
 * 想在 e2e / 单测里启用就设 `PIA_<NAME>_COMMAND=<假命令的路径>`；设成空字符串表示明确关闭。
 */
import { existsSync } from "node:fs";
import { bus } from "./bus.ts";
import { forgetCliProviderLimits } from "./cli-model-limits.ts";
import { config, env } from "./config.ts";
import { modelErrorMessage, type PiModels } from "./pi-adapter/index.ts";

/** 每家要给的适配：怎么找命令、怎么检测、怎么注册 */
export interface CliChannelAdapter<S extends { installed: boolean; loggedIn: boolean }, C extends { disposeAll(): void }> {
	/** 接口 / 界面里的渠道名：`claude-code`、`codex` */
	id: string;
	/** 日志里的名字 */
	label: string;
	/** 指定命令路径的环境变量名（不含 `PIA_` 前缀），如 `CLAUDE_COMMAND` */
	envName: string;
	/** 在本机自己找命令 */
	find(): string | null;
	/** 受管私有目录不涉及用户安装，Mock 测试也可查找。 */
	managed?: boolean;
	/** 受管渠道在生产环境禁止命令覆盖。 */
	allowCommandOverride?: () => boolean;
	invalidate?(): void;
	actions?: Record<string, () => Promise<unknown> | unknown>;
	/** 没找到命令时的说明 */
	notFound: string;
	detect(command: string): Promise<S>;
	/** 创建并注册渠道（`command` 是取最新路径的函数） */
	register(models: PiModels, command: () => string | null): Promise<C>;
	/** 重新检测时刷新已注册渠道的模型列表（没有就不刷新） */
	refresh?(models: PiModels, channel: C): Promise<void>;
	/** true = 已登录才注册（codex 要先问模型列表）；false = 装了就注册，登录状态只在卡片里显示 */
	requireLogin: boolean;
	/** 检测结果里附带的额外信息（只读本机状态，不读凭证） */
	extra?(): Record<string, unknown>;
	/** A verified exclusive operation can supply read-only status without probing. */
	busyStatus?(command: () => string | null): S | undefined;
}

export type CliChannelInfo<S> = S & { registered: boolean } & Record<string, unknown>;

export function createCliChannelService<S extends { installed: boolean; loggedIn: boolean }, C extends { disposeAll(): void }>(a: CliChannelAdapter<S, C>, retryDelaysMs: readonly number[] = [30_000, 60_000, 120_000, 300_000], cacheTtlMs = 30_000) {
	let channel: C | undefined;
	/** 渠道注册在哪个模型目录上（initModels 可能被调用多次，每次换一个新目录，要重新注册） */
	let registeredOn: PiModels | undefined;
	let stopped = false;
	let lastError = "";
	let failures = 0;
	let generation = 0;
	let retryTimer: NodeJS.Timeout | undefined;
	let revision = 0;
	let cache: { models: PiModels; cmd: string | null; status: S; at: number; channel: C | undefined } | undefined;
	let checking = new WeakMap<PiModels, { cmd: string | null; p: Promise<CliChannelInfo<S>> }>();
	const info = (models: PiModels, status: S): CliChannelInfo<S> => ({ ...structuredClone(status), ...a.extra?.(), registered: !!channel && registeredOn === models });
	function invalidate() {
		revision++; cache = undefined; checking = new WeakMap();
		a.invalidate?.();
	}
	function remember(models: PiModels, cmd: string | null, status: S) {
		cache = { models, cmd, status: structuredClone(status), at: Date.now(), channel };
	}
	const cancelRetry = () => { clearTimeout(retryTimer); retryTimer = undefined; };
	function retry(models: PiModels) {
		if (stopped || retryTimer) return;
		const ms = retryDelaysMs[Math.min(failures++, retryDelaysMs.length - 1)];
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			void start(models).catch(() => {});
		}, ms);
		retryTimer.unref();
	}

	/** 要用的命令路径：环境变量显式指定优先（空 = 关闭）；Mock 模式默认不找；否则在本机找。 */
	function command(): string | null {
		const forced = a.allowCommandOverride?.() === false ? undefined : env(a.envName);
		if (forced !== undefined) return forced.trim() && existsSync(forced.trim()) ? forced.trim() : null; // 路径还不存在 = 还没装
		return config.mock && !a.managed ? null : a.find();
	}

	/** 正在进行的注册（启动时后台注册，界面同时点检测会撞上；合并成一次，别注册两遍） */
	let pending: { models: PiModels; p: Promise<boolean> } | undefined;

	/** 找得到命令（且按要求已登录）就注册；返回注册后是否可用。 */
	function ensure(models: PiModels, known?: S): Promise<boolean> {
		if (channel && registeredOn === models) return Promise.resolve(true);
		// 并入正在进行的那次；没注册成时按当前检测状态立即再试一次
		if (pending?.models === models) return pending.p.then((ok) => ok || start(models, known));
		return start(models, known);
	}

	function start(models: PiModels, known?: S): Promise<boolean> {
		if (channel && registeredOn === models) return Promise.resolve(true);
		if (pending?.models === models) return pending.p;
		if (stopped) return Promise.resolve(false);
		cancelRetry();
		const attempt = generation, statusRevision = revision;
		const p = (async () => {
			const cmd = command();
			if (!cmd) { lastError = a.notFound; return false; }
			const status = known ?? (a.requireLogin ? await a.detect(cmd) : undefined);
			if (status && !stopped && statusRevision === revision && cmd === command()) remember(models, cmd, status);
			if (status && (!status.installed || (a.requireLogin && !status.loggedIn))) {
				lastError = String((status as S & { error?: string }).error || "尚未登录，请先到设置里登录");
				// Antigravity 用列模型探测登录；网络超时不能当成明确退出登录。
				if (status.installed && /timed?\s*out|timeout|超时|network|fetch failed|ECONN|网络/i.test(lastError)) retry(models);
				return false;
			}
			channel?.disposeAll();
			const registered = await a.register(models, command);
			if (stopped || attempt !== generation) { registered.disposeAll(); models.unregisterProvider(a.id); forgetCliProviderLimits(models, a.id); return false; }
			channel = registered;
			registeredOn = models;
			cache = undefined;
			if (status && statusRevision === revision && cmd === command()) remember(models, cmd, status);
			lastError = "";
			failures = 0;
			cancelRetry();
			bus.emit({ type: "models.changed", provider: a.id }); // 这一家注册上了（后台注册 / 装好后重新检测），界面重新拉模型列表
			return true;
		})().catch((e) => {
			lastError = modelErrorMessage(e);
			if (attempt === generation) retry(models);
			throw e;
		}).finally(() => {
			if (pending?.p === p) pending = undefined;
		});
		pending = { models, p };
		return p;
	}

	/** 检测并（装好了就）注册，不用重启服务；`recheck` 时顺便刷新模型列表。 */
	function check(models: PiModels, recheck = false): Promise<CliChannelInfo<S>> {
		const busy = a.busyStatus?.(command);
		if (busy) { revision++; cache = undefined; checking = new WeakMap(); return Promise.resolve(info(models, busy)); }
		if (recheck) invalidate();
		const cmd = command();
		const inFlight = checking.get(models);
		if (!recheck && inFlight?.cmd === cmd) return inFlight.p;
		const cached = !recheck && cache?.models === models && cache.cmd === cmd && cache.channel === channel && Date.now() - cache.at < cacheTtlMs ? cache.status : undefined;
		const current = ++revision;
		const p = (async () => {
			const status = cached ?? (cmd ? await a.detect(cmd) : ({ installed: false, loggedIn: false, ...(a.managed ? {} : { error: a.notFound }) } as unknown as S));
			// 已被重新检测、换路径或关闭取代的慢探针不能改注册状态或回填旧缓存。
			if (stopped || current !== revision || cmd !== command()) return info(models, status);
			if (!status.installed || (a.requireLogin && !status.loggedIn)) { generation++; cancelRetry(); }
			if ((!status.installed || (a.requireLogin && !status.loggedIn)) && channel) {
				channel.disposeAll();
				channel = undefined;
				registeredOn = undefined;
				cache = undefined;
				models.unregisterProvider(a.id); forgetCliProviderLimits(models, a.id);
				bus.emit({ type: "models.changed", provider: a.id });
			}
			const wasRegistered = !!channel && registeredOn === models;
			if (status.installed) {
				try {
					if (await ensure(models, status)) {
						if (recheck && wasRegistered && channel && a.refresh) {
							await a.refresh(models, channel);
							bus.emit({ type: "models.changed", provider: a.id });
						}
					}
				} catch (e) {
					console.error(`[${a.id}] 注册模型渠道失败`, e);
				}
			}
			// 命中不延长 TTL，避免持续访问永不重新探测。
			if (!cached && !stopped && current === revision && cmd === command()) remember(models, cmd, status);
			return info(models, status);
		})().finally(() => { if (checking.get(models)?.p === p) checking.delete(models); });
		checking.set(models, { cmd, p });
		return p;
	}

	/**
	 * 已核对结果的就地更新：切号同步校验已经拿到真实状态（如 agy 的 families），不再重新探测，
	 * 直接写 30s 状态缓存、按需注册 / 刷新模型列表并通知界面。
	 */
	function applyVerified(models: PiModels, status: { installed: boolean; loggedIn: boolean }): Promise<boolean> {
		revision++; cache = undefined; checking = new WeakMap();
		return ensure(models, status as S).then(async (ok) => {
			if (!ok) return false;
			// 已注册在同一模型目录上时 refresh 会复用刚记住的探测结果，不会再多跑一次命令行。
			if (channel && registeredOn === models && a.refresh) await a.refresh(models, channel).catch(() => {});
			remember(models, command(), status as S);
			bus.emit({ type: "models.changed", provider: a.id });
			return true;
		}).catch((e) => { lastError = modelErrorMessage(e); return false; });
	}

	/** 单飞后台刷新：秒切 / 切回 Google 账号时不阻塞 HTTP 响应；同一时间只跑一次，但在途期间的请求排队再跑一次。 */
	let background: Promise<void> | undefined;
	let backgroundQueued = false;
	function refreshInBackground(models: PiModels): void {
		// 上次刷新还没结束时用户又切了账号：记为待跑，绝不丢弃最新一次切号。
		if (background) { backgroundQueued = true; return; }
		background = (async () => {
			do {
				backgroundQueued = false;
				await check(models, true).then(() => {}, () => {});
			} while (backgroundQueued && !stopped);
		})().finally(() => { background = undefined; });
	}

	return {
		id: a.id,
		label: a.label,
		error: () => lastError,
		actions: a.actions && Object.fromEntries(Object.entries(a.actions).map(([name, run]) => [name, () => { invalidate(); return run(); }])),
		invalidate,
		command,
		registered: () => !!channel,
		/** 正在注册这一家的 Promise；没在注册返回 undefined */
		registering: (): Promise<boolean> | undefined => pending?.p,
		ensure: (models: PiModels) => ensure(models),
		check,
		applyVerified,
		refreshInBackground,
		/** 服务关闭：结束还在跑的进程 */
		dispose: () => { stopped = true; generation++; revision++; cache = undefined; checking = new WeakMap(); cancelRetry(); channel?.disposeAll(); channel = undefined; registeredOn = undefined; },
	};
}

export type CliChannelService = ReturnType<typeof createCliChannelService>;
