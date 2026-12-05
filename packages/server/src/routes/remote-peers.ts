import type { Hono } from "hono";
import { localOnly, type Env } from "./common.ts";
import { RemotePeerError, listPeers, pairRemote, pollRemote, cancelRemotePair, patchPeer, deletePeer, probePeer } from "../remote-peers.ts";
export function mountRemotePeerRoutes(app:Hono<Env>) {
	app.use("/api/remote-peers",localOnly);
	app.use("/api/remote-peers/*",localOnly);
	app.get("/api/remote-peers",c=>c.json({peers:listPeers()}));
	app.post("/api/remote-peers/pair",async c=>{
		try { return c.json(await pairRemote(await c.req.json())); }
		catch (e) { return c.json({error:e instanceof RemotePeerError || (e instanceof Error && e.message === "不能连接这台电脑自己") ? e.message : "配对失败，请检查地址、身份和配对码"},400); }
	});
	app.get("/api/remote-peers/pair/:id",async c=>{
		try { return c.json(await pollRemote(c.req.param("id"))); }
		catch { return c.json({error:"远端暂时不可用"},502); }
	});
	app.delete("/api/remote-peers/pair/:id",c=>{cancelRemotePair(c.req.param("id"));return c.json({ok:true});});
	app.patch("/api/remote-peers/:id",async c=>{
		try { return c.json({peer:patchPeer(c.req.param("id"),await c.req.json())}); }
		catch { return c.json({error:"名称或地址无效"},400); }
	});
	app.delete("/api/remote-peers/:id",async c=>{await deletePeer(c.req.param("id"));return c.json({ok:true});});
	app.post("/api/remote-peers/:id/probe",async c=>{
		try { return c.json(await probePeer(c.req.param("id"))); }
		catch { return c.json({error:"远端电脑不存在"},404); }
	});
}
