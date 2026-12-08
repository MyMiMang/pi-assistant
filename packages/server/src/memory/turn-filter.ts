/**
 * 一轮对话要不要自动写进高级记忆（纯逻辑，好单测）。
 *  - 去系统回声：<state_delta>/<memory>/<turn_context> 注入块和召回列表回显都不回写，避免自我循环；
 *  - 拦系统自动事件：后台命令结束、主动推进、帮手回报这类通知不是用户的话；
 *  - 拦纯寒暄/单字口令：只回「好」「继续」这种没有信息量的一轮，写进去就是流水账；
 *  - 收紧长度：整轮太长会在 Hindsight 整理阶段触发模型输出超长、反复重算。
 */
const SYSTEM_BLOCK = /<(?:state_delta|memory|turn_context)>[\s\S]*?<\/(?:state_delta|memory|turn_context)>/g;
const ECHO = /^[-*]?\s*\[(?:hs|mem)_[\w-]+\]\s*\([^)\n]*\).*$/gm;

/** 去掉召回结果回显（原文以 [hs_xxx] (日期) 开头的那种行） */
export const stripRecallEcho = (text: string) => text.replace(ECHO, "").replace(/\n{3,}/g, "\n\n").trim();

/** 系统自动事件：这些消息不是用户在说话 */
const SYSTEM_PREFIXES = ["（系统通知：", "（后台命令结束）", "（主动推进）", "（用户确认了项目", "（帮手"];

/** 纯确认/寒暄，没有信息量 */
const ACK = new Set([
	"修", "好", "好的", "好滴", "可以", "行", "嗯", "哦", "收到", "了解", "明白", "谢谢", "感谢", "继续", "继续吧", "就这么干",
	"ok", "okay", "yes", "no", "sure", "go", "thx", "thanks", "1",
]);
/** 助理这轮给出的明确决定/结果（有这些词就不算纯寒暄） */
const DECISION = /决定|结论|方案|完成|已改|已修|修复|新增|删除|改成|同意|确认|通过|失败|结果|导出|保存|生成|发送|上线|部署|提交/;

const USER_MAX = 1500;
const ASSISTANT_MAX = 2000;

const clean = (text: string) => stripRecallEcho(text.replace(SYSTEM_BLOCK, " ")).trim();
const normalized = (text: string) => text.trim().replace(/^[\s，。！？、,.!?~～]+|[\s，。！？、,.!?~～]+$/g, "").toLowerCase();

export function filterRetainTurn(input: { user: string; assistant: string }): { retain: boolean; reason?: string; user: string; assistant: string } {
	const user = clean(input.user).slice(0, USER_MAX);
	const assistant = clean(input.assistant).slice(0, ASSISTANT_MAX);
	if (!user) return { retain: false, reason: "empty", user, assistant };
	if (SYSTEM_PREFIXES.some((p) => user.startsWith(p))) return { retain: false, reason: "system_event", user, assistant };
	if (ACK.has(normalized(user)) && (assistant.length < 120 || !DECISION.test(assistant))) return { retain: false, reason: "trivial_ack", user, assistant };
	return { retain: true, user, assistant };
}
