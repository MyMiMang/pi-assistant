/** Whitelisted MCP readiness diagnostics: never include paths, tokens, session IDs or tool input. */
export class AcpDiagnostics {
 private runId = "";
 private transport: "http" | "stdio" = "http";
 private initializedAt: number | undefined;
 private toolsListedAt: number | undefined;
 private returnedToolCount = 0;
 private prompted = false;
 constructor(private generation: number | undefined, private expectedToolCount: number, private log = (message: string) => console.info(message), private warn = (message: string) => console.warn(message)) {}
 private event(event: string) { this.log(`[acp] ${JSON.stringify({ event, at: Date.now(), runId: this.runId, generation: this.generation, transport: this.transport, expectedToolCount: this.expectedToolCount, initializedAt: this.initializedAt, toolsListedAt: this.toolsListedAt, returnedToolCount: this.returnedToolCount })}`); }
 start(runId: string, transport: "http" | "stdio") { this.runId = runId; this.transport = transport; this.event("bridge-start"); }
 discovery(event: "initialize" | "tools/list", at: number, count: number) {
  if (event === "initialize") this.initializedAt = at;
  else { this.toolsListedAt = at; this.returnedToolCount = count; }
  this.event(event);
 }
 sessionReady(method = "session/new") { this.event(`${method}-ready`); }
 prompt() {
  if (this.prompted) return; this.prompted = true;
  this.event("first-prompt");
  if (this.expectedToolCount > 0 && this.toolsListedAt === undefined) this.warn(`[acp] 警告：首个 prompt 发出前尚未收到工具目录请求 ${JSON.stringify({ runId: this.runId, generation: this.generation, transport: this.transport, expectedToolCount: this.expectedToolCount })}`);
 }
}
