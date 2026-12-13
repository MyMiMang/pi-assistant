/** 只有该错误表示握手成功、尚未发送 prompt、工具目录等待超时。 */
export class AcpMcpNotReadyError extends Error {
	readonly name = "AcpMcpNotReadyError";
}

type InactivityInfo = { runningNativeTools: number; pendingBridgeCalls: number; timeoutMs: number };

/** Whitelisted MCP readiness and inactivity diagnostics: never include paths, tokens, session IDs or tool input. */
export class AcpDiagnostics {
	private runId = "";
	private transport: "http" | "stdio" = "http";
	private initializedAt: number | undefined;
	private toolsListedAt: number | undefined;
	private returnedToolCount = 0;
	private prompted = false;
	private cancelled = false;
	private readonly waiters = new Set<(ready: boolean) => void>();

	constructor(
		private generation: number | undefined,
		private expectedToolCount: number,
		private log = (message: string) => console.info(message),
		private warn = (message: string) => console.warn(message),
	) {}

	get hasToolsListed(): boolean { return this.toolsListedAt !== undefined; }

	waitForToolsList(timeoutMs: number): Promise<boolean> {
		if (this.hasToolsListed) return Promise.resolve(true);
		if (this.cancelled || timeoutMs <= 0) return Promise.resolve(false);
		return new Promise(resolve => {
			const finish = (ready: boolean) => {
				clearTimeout(timer);
				this.waiters.delete(finish);
				resolve(ready);
			};
			const timer = setTimeout(() => finish(false), timeoutMs);
			timer.unref();
			this.waiters.add(finish);
		});
	}

	cancelWait(): void {
		this.cancelled = true;
		for (const finish of this.waiters) finish(false);
	}

	private event(event: string, fields?: { attempt: number; maxAttempts: number } | { attempts: number } | InactivityInfo) {
		this.log(`[acp] ${JSON.stringify({
			event, at: Date.now(), runId: this.runId, generation: this.generation, transport: this.transport,
			expectedToolCount: this.expectedToolCount, initializedAt: this.initializedAt,
			toolsListedAt: this.toolsListedAt, returnedToolCount: this.returnedToolCount, ...fields,
		})}`);
	}
	start(runId: string, transport: "http" | "stdio") {
		this.runId = runId;
		this.transport = transport;
		this.event("bridge-start");
	}
	discovery(event: "initialize" | "tools/list", at: number, count: number) {
		if (event === "initialize") this.initializedAt = at;
		else {
			this.toolsListedAt = at;
			this.returnedToolCount = count;
			for (const finish of this.waiters) finish(true);
		}
		this.event(event);
	}
	sessionReady(method = "session/new") { this.event(`${method}-ready`); }
	mcpRetry(attempt: number, maxAttempts: number) { this.event("mcp-ready-retry", { attempt, maxAttempts }); }
	mcpFailed(attempts: number) { this.event("mcp-ready-failed", { attempts }); }
	inactivity({ runningNativeTools, pendingBridgeCalls, timeoutMs }: InactivityInfo) {
		this.event("inactivity", { runningNativeTools, pendingBridgeCalls, timeoutMs });
	}
	prompt() {
		if (this.prompted) return;
		this.prompted = true;
		this.event("first-prompt");
		if (this.expectedToolCount > 0 && !this.hasToolsListed) this.warn(`[acp] 警告：首个 prompt 发出前尚未收到工具目录请求 ${JSON.stringify({ runId: this.runId, generation: this.generation, transport: this.transport, expectedToolCount: this.expectedToolCount })}`);
	}
}
