import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ProviderQuotaSnapshot } from "@pi-assistant/shared";
import type { Env } from "./common.ts";

export type QuotaReader = (provider: string, model?: string, refresh?: boolean, signal?: AbortSignal) => Promise<ProviderQuotaSnapshot>;
export function mountQuotaRoutes(app: Hono<Env>, read: QuotaReader) {
	// 同 context 接口：本机或任一已配对设备；不要求主人权限。
	app.use("/api/quota*", async (c, next) => {
		c.header("Cache-Control", "no-store");
		const caller = c.get("caller");
		if (!caller?.local && !caller?.deviceId) return c.json({ error: "unauthorized" }, 401);
		return next();
	});
	app.get("/api/quota", async c => {
		const provider = c.req.query("provider"), model = c.req.query("model");
		if (!valid(provider, 128) || (model !== undefined && !valid(model, 512))) return c.json({ error: "invalid_quota_request" }, 400);
		return c.json(await read(provider, model, false, c.req.raw.signal));
	});
	app.post("/api/quota/refresh", bodyLimit({ maxSize: 4096 }), async c => {
		const body = await c.req.json().catch(() => null);
		if (!body || !valid(body.provider, 128) || (body.model !== undefined && !valid(body.model, 512))) return c.json({ error: "invalid_quota_request" }, 400);
		return c.json(await read(body.provider, body.model, true, c.req.raw.signal));
	});
}
function valid(value: unknown, max: number): value is string { return typeof value === "string" && !!value.trim() && value.length <= max; }
