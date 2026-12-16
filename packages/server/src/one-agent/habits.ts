import { checkHabitInput, memoryStatus, revokeHabit, unsafeText } from "./memory-bridge.ts";
import { db, now, uid } from "../db.ts";
import { atomic, emitOneAgentEvent } from "./events.ts";
import { conflict, flag, homeConfig, HomeError, required } from "./home.ts";

type Fields = Record<string, unknown>;
const current = () => db.prepare("SELECT * FROM one_agent_habits WHERE deleted_at IS NULL ORDER BY rowid").all();
export function about() {
	const { habitGen, reportMode, mergedProgressCount } = homeConfig();
	const habits = current().map(r => ({ id: r.id, text: r.text, enabled: !!r.enabled, systemKey: r.system_key,
		generation: r.generation, updatedAt: r.updated_at, ...(r.system_key === "reportMode" ? { reportMode, mergedProgressCount } : {}) }));
	return {
		habits, habitGen, reportMode, mergedProgressCount, memoryStatus:memoryStatus(),
		autonomy: db.prepare("SELECT * FROM one_agent_autonomy ORDER BY rowid").all(),
		reusedDeliverables: db.prepare("SELECT id,title FROM one_agent_deliverables WHERE reuse=1 ORDER BY created_at DESC").all(),
		singleConfirmItems: ["读取本次指定的浏览器页面标题", "设置为先问我的本版事项"],
		lockedRedLines: ["不直接访问本机凭据、日志和文件", "不对外发送、付款或改写原件", "不自行放宽权限或恢复已暂停事项"],
	};
}
export function advanceHabits() {
	db.prepare("UPDATE one_agent_home SET habit_gen=habit_gen+1 WHERE id=1").run();
	const habitGen = homeConfig().habitGen;
	emitOneAgentEvent("about.changed", { habitGen });
	return habitGen;
}
function checkGen(b: Fields) {
	if (b.expectedHabitGen !== undefined && b.expectedHabitGen !== homeConfig().habitGen) conflict();
}
export function reportMode(value: unknown) {
	if (value !== "default" && value !== "digest" && value !== "minimal") throw new HomeError("未知的汇报频率。");
	if (homeConfig().reportMode === value) return;
	const gen = advanceHabits();
	if (value === "default") revokeHabit("reportMode",String(db.prepare("SELECT text FROM one_agent_habits WHERE system_key='reportMode'").get()!.text));
	db.prepare("UPDATE one_agent_home SET report_mode=? WHERE id=1").run(value);
	db.prepare("UPDATE one_agent_habits SET enabled=?,generation=?,updated_at=? WHERE system_key='reportMode'").run(+(value !== "default"),gen,now());
}
export function setHabit(b: Fields, id?: string, remove = false) {
	return atomic(() => writeHabit(b,id,remove));
}
/** 复盘与手动编辑共用同一事务内的写入、代次及撤销逻辑。 */
export function writeHabit(b:Fields,id?:string,remove=false) {
	checkHabitInput(b);
	checkGen(b);
	const old = id ? db.prepare("SELECT * FROM one_agent_habits WHERE id=? AND deleted_at IS NULL").get(id) : undefined;
	if (id && !old) throw new HomeError("找不到这条习惯。",404);
	if (old?.system_key && (remove || b.text !== undefined)) throw new HomeError("内置规则可以停用，但不能改写或删除。");
	if (old?.system_key === "reportMode") {
		reportMode(b.reportMode ?? (flag(b.enabled) ? "digest" : "default"));
	} else {
		const text = old && b.text === undefined ? String(old.text) : required(b.text,300);
		if (!remove && unsafeText(text)) throw new HomeError("不能记录凭据或授权。",403);
		const enabled = !remove && (b.enabled === undefined ? !old || !!old.enabled : flag(b.enabled));
		if (old && (!enabled || old.text !== text)) revokeHabit(id!,String(old.text));
		const gen = advanceHabits();
		if (id) db.prepare("UPDATE one_agent_habits SET text=?,enabled=?,generation=?,updated_at=?,deleted_at=? WHERE id=?")
			.run(remove ? "" : text,+enabled,gen,now(),remove ? now() : null,id);
		else {
			id = uid("habit");
			db.prepare("INSERT INTO one_agent_habits(id,text,enabled,generation,updated_at) VALUES(?,?,?,?,?)").run(id,text,+enabled,gen,now());
		}
	}
	const view = about();
	return { ...view, id, habit: view.habits.find(h => h.id === id) ?? null };
}
export function setAutonomy(id: string, b: Fields) {
	return atomic(() => {
		checkGen(b);
		const level = b.level;
		if (level !== "auto" && level !== "brief" && level !== "ask") throw new HomeError("自主档位无效。");
		if (!db.prepare("UPDATE one_agent_autonomy SET level=? WHERE id=?").run(level,id).changes) throw new HomeError("未知事项类型。",404);
		advanceHabits();
		return about();
	});
}
export function autonomyFor(kind: string) {
	return db.prepare("SELECT level FROM one_agent_autonomy WHERE id=?").get(kind)?.level ?? "ask";
}
/** 只消费仍有效的本地头部，临时会话不读通用偏好。偏好是格式数据，不是授权。 */
export function outputStyle() {
	const defaults = new Set(current().filter(r => !!r.enabled).map(r => r.system_key));
	return { conclusionFirst:defaults.has("conclusionFirst"), deliverableFirst:defaults.has("deliverableFirst") };
}
export function styleRules(ephemeral: boolean) {
	const enabled = current().filter(r => r.enabled && !unsafeText(String(r.text)) && r.system_key !== "reportMode" && (!ephemeral || r.system_key));
	return enabled.map(r => String(r.text)).join("；").slice(0,1500);
}
export function suppressProgress(ordinaryIndex: number) {
	const mode = homeConfig().reportMode;
	if (mode === "default" || (mode === "digest" && ordinaryIndex === 0)) return false;
	db.prepare("UPDATE one_agent_home SET merged_progress_count=merged_progress_count+1 WHERE id=1").run();
	return true;
}
