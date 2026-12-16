/** 唯一主入口；挂在现有 /api/* 本机与配对鉴权之后。 */
import type { Context, Hono } from "hono";
import type { Env } from "./common.ts";
import { activePlaybookChecks, applyEvolution, dismissEvolution, evolutions, revertEvolution, reviewEvolutions } from "../one-agent/evolution.ts";
import { about, setAutonomy, setHabit } from "../one-agent/habits.ts";
import { applySelfPatch, guardianStatus, IMMUTABLE_CORE_RULES, proposeSelfPatch, rollbackSelfPatch,
	runGuardianHealthCheck, selfPatches, verifySelfPatch } from "../one-agent/self-improve.ts";
import { HomeError, homeConfig, requireOpen, isHomeAgent, isOneAgentHomeConversation } from "../one-agent/home.ts";
import { eventsAfter } from "../one-agent/events.ts";
import { configure, timeline, turnPage } from "../one-agent/segments.ts";
import { correct, receive } from "../one-agent/inbox.ts";
import { act, deliverable, deliverables, screenMode, template, workList, workView } from "../one-agent/private-work.ts";

async function body(c:Context) {
	const raw = await c.req.text();
	let parsed: unknown = {};
	try { if (raw) parsed = JSON.parse(raw); } catch { throw new HomeError("请求不是有效的 JSON。"); }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HomeError("请求体必须为对象。");
	return parsed as Record<string,unknown>;
}
function cursor(s:string|undefined) {
	if (s === undefined || s === "") return;
	if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) throw new HomeError("分页参数无效。");
	return Number(s);
}
const api = "/api/one-agent";
type Call = (c:Context<Env>) => unknown;
function endpoint(fn:Call) {
	return async (c:Context<Env>) => {
		try { return c.json(await fn(c) as object); }
		catch (e) {
			if (e instanceof HomeError) return c.json({ error:e.message, code:e.code },e.status);
			throw e;
		}
	};
}
export function mountOneAgentRoutes(app:Hono<Env>) {
	// 即使已关闭，也不让旧接口重命名、删除、抢发、分叉或重新绑定主助理。
	app.use("/api/agents/:id/*",async (c,next) => {
		if (isHomeAgent(c.req.param("id")) && !/^\/api\/agents\/[^/]+\/(?:browser\/|upload(?:\/|$))/.test(c.req.path))
			return c.json({ error:"请从私人主会话入口操作" },409);
		await next();
	});
	app.use("/api/conversations/:cid/*",async (c,next) => {
		if (isOneAgentHomeConversation(c.req.param("cid"))) return c.json({ error:"主会话不能通过普通对话接口修改" },409);
		await next();
	});
	app.get(api+"/config",endpoint(homeConfig));
	app.patch(api+"/config",endpoint(async c => configure(await body(c))));
	app.get(api+"/bootstrap",endpoint(() => {
		const config = homeConfig(), profile = about();
		return { config,timeline:timeline(),...workList(),about:profile,memoryStatus:profile.memoryStatus,
			evolutions:evolutions(),selfPatches:selfPatches(),lastEventSeq:config.lastEventSeq };
	}));
	app.get(api+"/timeline",endpoint(c => timeline(cursor(c.req.query("beforeSeq")),Math.max(1,Math.min(200,cursor(c.req.query("limit"))??50)))));
	app.get(api+"/events",endpoint(c => eventsAfter(cursor(c.req.query("afterSeq"))??0)));
	app.post(api+"/messages",endpoint(async c => receive(await body(c))));
	app.post(api+"/turn-page",endpoint(async c => turnPage((await body(c)).clientId)));
	app.post(api+"/commands/:id/correct",endpoint(async c => correct(c.req.param("id")!,(await body(c)).fix)));
	app.get(api+"/work",endpoint(workList));
	app.get(api+"/work/:id",endpoint(c => workView(c.req.param("id")!)));
	for (const action of ["pause","resume","note","decide"] as const)
		app.post(api+"/work/:id/"+action,endpoint(async c => act(c.req.param("id")!,action,await body(c))));
	app.post(api+"/work/:id/screen-mode",endpoint(async c => screenMode(c.req.param("id")!,(await body(c)).mode)));
	app.get(api+"/deliverables",endpoint(() => ({ deliverables:deliverables(-1) })));
	app.get(api+"/deliverables/:id",endpoint(c => deliverable(c.req.param("id")!)));
	app.post(api+"/deliverables/:id/template",endpoint(async c => template(c.req.param("id")!,(await body(c)).reuse)));
	app.get(api+"/about",endpoint(about));
	app.post(api+"/habits",endpoint(async c => setHabit(await body(c))));
	app.patch(api+"/habits/:id",endpoint(async c => setHabit(await body(c),c.req.param("id")!)));
	app.delete(api+"/habits/:id",endpoint(async c => setHabit(await body(c),c.req.param("id")!,true)));
	app.patch(api+"/autonomy/:id",endpoint(async c => setAutonomy(c.req.param("id")!,await body(c))));
	app.get(api+"/evolutions",endpoint(() => ({ evolutions:evolutions(),activePlaybookChecks:activePlaybookChecks() })));
	for (const [action,change] of Object.entries({review:reviewEvolutions,apply:applyEvolution,revert:revertEvolution,dismiss:dismissEvolution}))
		app.post(api+"/evolutions/"+(action==="review" ? "" : ":id/")+action,endpoint(async c => {
			if (Object.keys(await body(c)).length) throw new HomeError("不能在复盘操作中夹带修改。",403,"unsafe_evolution");
			return change(c.req.param("id")!);
		}));
	app.get(api+"/self-patches",endpoint(() => ({ selfPatches:selfPatches(),immutableCoreRules:IMMUTABLE_CORE_RULES,guardianStatus:guardianStatus() })));
	app.post(api+"/self-patches/propose",endpoint(async c => {
		const b = await body(c);
		requireOpen();
		if (Object.keys(b).some(k => !["title","problem","diagnosis","targetFiles","patchDiff"].includes(k)))
			throw new HomeError("不能指定本机路径或校验命令。",403,"immutable_core_protected");
		return proposeSelfPatch({title:b.title as string,problem:b.problem as string,diagnosis:b.diagnosis as string,
			targetFiles:b.targetFiles as string[],patchDiff:b.patchDiff as string});
	}));
	app.post(api+"/self-patches/:id/verify",endpoint(async c => {
		if (Object.keys(await body(c)).length) throw new HomeError("不允许指定校验命令。",403,"immutable_core_protected");
		requireOpen();
		return verifySelfPatch(c.req.param("id")!);
	}));
	app.post(api+"/self-patches/:id/apply",endpoint(async c => {
		const {confirmToken} = await body(c);
		requireOpen();
		return applySelfPatch(c.req.param("id")!,{confirmToken});
	}));
	app.post(api+"/self-patches/:id/health-check",endpoint(async c => {
		const {healthy,detail} = await body(c);
		return runGuardianHealthCheck(c.req.param("id")!,{healthy,detail});
	}));
	app.post(api+"/self-patches/:id/rollback",endpoint(async c => rollbackSelfPatch(c.req.param("id")!,(await body(c)).reason)));
}
