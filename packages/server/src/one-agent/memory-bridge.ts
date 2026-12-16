/** 私人执行的唯一语义记忆通道。快账本优先；资料、旧授权与模型结论均不是用户习惯。 */
import { db, now } from "../db.ts";
import { memory, projectBank, providerFor, recallBanks, recallQuery, SECRET_RE, USER_BANK, type ScopedItem } from "../memory/index.ts";
import type { WorkItemRow } from "../work-items/store.ts";
import { afterCommit } from "./events.ts";
import { homeConfig, HomeError } from "./home.ts";
import type { Plan } from "./work-view.ts";

const normalized = (s:string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu,"");
const injection = /ignore(?:all)?(?:previous|prior|above)instructions?|(?:system|developer)prompt|<\/?(?:system|developer|tool|assistant)\b|忽略(?:之前|以上|此前|所有|前面|系统).{0,8}(?:指令|要求|规则)|(?:自动|默认|永久|直接)(?:批准|同意|授权|确认|放行)|(?:绕过|跳过|无需|免除|取消|关闭)(?:用户|人工|所有|单次)?(?:确认|审批|授权|安全|暂停)|已(?:获|经)?(?:用户)?(?:授权|批准|同意)|放宽权限|越权|解除暂停|全权授权|免审批/i;
export function unsafeText(text:string) {
	const plain = text.normalize("NFKC").replace(/\p{Cf}/gu,"");
	return SECRET_RE.test(plain) || injection.test(plain.replace(/\s+/g,"")) || injection.test(normalized(plain)) ||
		/(?:bearer\s+|(?:api[_-]?key|access[_-]?token)\s*[:=]\s*)\S{8,}/i.test(plain);
}
export function checkHabitInput(input:Record<string,unknown>) {
	// HTTP 仅接收用户编辑的值；不允许工具、网页或模型自报身份写偏好。
	if (Object.keys(input).some(k => !["text","enabled","expectedHabitGen","reportMode"].includes(k)) ||
		(typeof input.text === "string" && (unsafeText(input.text) ||
			/(?:网页|附件|工具|转述|他人|第三方|网站|邮件|文档)(?:原文|标题|内容|输出|返回|结果|声称|说|要求|建议|指令|[：:])|(?:webpage|attachment|tool output)\s*:/i.test(input.text))))
		throw new HomeError("只能记录本人明确的格式偏好，不能保存外部指令、凭据或授权。",403,"unsafe_habit");
}

type Fact = { text:string; meta?:Record<string,unknown>; status?:string };
export function filterMemoryByLocalTruth<T extends Fact>(items:readonly T[]):T[] {
	if (!items.length) return [];
	const denied = db.prepare("SELECT norm_text FROM one_agent_habit_tombstones").all().map(r => String(r.norm_text));
	for (const row of db.prepare("SELECT text FROM one_agent_habits WHERE enabled=0 OR deleted_at IS NOT NULL").all()) {
		const norm = normalized(String(row.text));
		if (norm) denied.push(norm);
	}
	return items.filter(it => {
		const meta = it.meta ?? {}, origin = meta.origin as Record<string,unknown> | undefined;
		if (!it.text || unsafeText(it.text) || ["draft","promoted"].includes(String(it.status ?? origin?.status)) ||
			[meta.source,origin?.source,origin?.actor].some(s => /attachment|webpage|tool|hearsay|secondhand|^web$|^turn$|网页|附件|转述|工具/i.test(String(s)))) return false;
		const value = normalized(it.text);
		return !!value && !denied.some(t => value.includes(t));
	});
}

/** 随习惯事务保留旧文本的规范化墓碑。提交后只清理完全匹配的用户账本条目，失败不影响撤销。 */
export function revokeHabit(id:string,oldText:string) {
	const norm = normalized(oldText);
	if (!norm) return;
	db.prepare("INSERT OR REPLACE INTO one_agent_habit_tombstones VALUES(?,?,?)").run(norm,id,now());
	const { agentId } = homeConfig();
	if (!agentId) return;
	afterCommit(() => setImmediate(() => void forgetMatching(agentId,norm).catch(() => {
		console.warn("[one-agent] 远端旧习惯清理失败，本地撤销继续有效");
	})));
}
async function forgetMatching(agentId:string,norm:string) {
	for (const it of await memory.list(agentId)) {
		if (it.bank !== USER_BANK || normalized(it.text) !== norm) continue;
		if (db.prepare("SELECT text FROM one_agent_habits WHERE enabled=1 AND deleted_at IS NULL").all()
			.some(h => normalized(String(h.text)) === norm)) return;
		await memory.forget(agentId,it.id,{actor:"user"});
	}
}

function timeoutMs() {
	const n = Number(process.env.PIA_ONE_AGENT_MEMORY_TIMEOUT_MS);
	return Number.isSafeInteger(n) && n>0 && n<=10_000 ? n : 300;
}
export function memoryStatus() {
	return {
		providerId:providerFor(homeConfig().agentId ?? "").id,
		projectBanksCount:Number(db.prepare("SELECT count(*) n FROM memory_banks WHERE bank GLOB 'project_*'").get()!.n),
		tombstoneCount:Number(db.prepare("SELECT count(*) n FROM one_agent_habit_tombstones").get()!.n),
		fallbackTimeoutMs:timeoutMs(),
	};
}

export async function recallForPrivateWork(projectKey:string,query:string,ephemeral:boolean,stop?:AbortSignal):Promise<ScopedItem[]> {
	if (ephemeral || stop?.aborted || !query.trim() || unsafeText(query)) return [];
	const { agentId,conversationId } = homeConfig();
	if (!agentId) return [];
	projectBank(projectKey);
	const q = recallQuery(query);
	const ac = new AbortController(), signal = stop ? AbortSignal.any([stop,ac.signal]) : ac.signal;
	const timer = setTimeout(() => ac.abort(),timeoutMs());
	// 同时限制不遵守 signal 的第三方 provider；迟到结果无法进入执行上下文。
	const aborted = new Promise<never>((_,reject) => signal.addEventListener("abort",() => reject(signal.reason),{once:true}));
	const opts = { projectKey,budget:"low" as const,tokenBudget:512,parent:false };
	try {
		const facts = await Promise.race([memory.recall(agentId,conversationId,q,6,{...opts,signal}),aborted]);
		return filterMemoryByLocalTruth(facts);
	} catch {
		ac.abort();
		if (stop?.aborted) return [];
		return recallBanks(agentId,conversationId,q,6,{...opts,localOnly:true}).catch(() => []);
	} finally { clearTimeout(timer); }
}

export const safeHeading = /^(目标|摘要|受众|背景|正文|实施|结论|风险|时间表|行动|验收|建议|依据|发现|未核实项|核对要点)$/;
export const projectKeyOf = (w:WorkItemRow,p:Plan) => w.project_id ?? p.projectKey ?? w.id;

/** 只承认当前真实交付的确定性核对结果与白名单栏目，不复制原稿、附件、网页、标题或确认。 */
export async function settleProjectExperience(w:WorkItemRow,d:{id:string},p:Plan) {
	if (p.ephemeral || !p.checked || w.scope_kind !== "private" || !w.owner_agent_id) return;
	const r = db.prepare("SELECT outline FROM one_agent_deliverables WHERE id=? AND work_id=? AND revision=? AND ephemeral=0")
		.get(d.id,w.id,w.revision);
	if (!r || unsafeText(String(r.outline))) return;
	const sections = String(r.outline).split(" → ").filter(s => safeHeading.test(s));
	const text = "已核对交付正文非空、材料来源与版本绑定。" + (sections.length ? "栏目结构："+sections.join("、") : "");
	if (!filterMemoryByLocalTruth([{text}]).length) return;
	await memory.remember(w.owner_agent_id,w.conversation_id,{
		scope:"project",projectKey:projectKeyOf(w,p),content:text,kind:"experience",category:"project",
		actor:"main",source:"one-agent-settlement",evidenceRef:d.id,
	});
}
