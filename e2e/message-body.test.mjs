/**
 * 助手消息正文气泡的显示判定（纯函数，node:test；不启动浏览器 / 不构建 / 不连模型）。
 *
 * 事故背景：
 * 1) 请求失败的那一轮，服务端落库 `content: ""` + `status: "error"`。旧实现只在「有正文」或
 *    「流式中且无思考」时渲染气泡，而错误文案写在气泡里 → 失败轮什么都不显示，只剩「引用」。
 * 2) Codex 额度耗尽被说成「限流，可以重发」：重发不会成功，只能等额度恢复或换模型。
 * 3) 旧记录里 `status: "done"` + `content: ""` + 无 thinking / 无附件的空回合，界面上同样空白。
 * 这里覆盖：错误分类、对象 / 数组错误可读化、凭据过滤、旧空记录兜底，以及各种不能误插兜底的中间态。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantErrorDetail, assistantErrorKind, assistantErrorText, botBodyView, legacyCompactionFallback } from "../apps/web/src/message-body.ts";

const view = (p) => botBodyView({ body: "", thinking: false, status: "done", error: undefined, ...p });

test("有正文：照常渲染气泡", () => {
	const v = view({ body: "好，我先看一下。", status: "done" });
	assert.equal(v.showBubble, true);
	assert.equal(v.showError, false);
	assert.equal(v.showEmpty, false);
	assert.equal(v.showInterrupted, false);
});

test("失败且没有正文：仍然要渲染气泡并给出人话原因（旧实现这里什么都不显示）", () => {
	const v = view({ status: "error", error: "Request timed out." });
	assert.equal(v.showBubble, true, "失败轮必须有可见气泡，不能只剩「引用」");
	assert.equal(v.showError, true);
	assert.equal(v.errorKind, "timeout");
	assert.match(v.errorText, /超时/);
	assert.match(v.errorText, /重发|换模型/);
	assert.equal(v.errorRaw, "Request timed out.");
	assert.equal(v.showEmpty, false, "错误轮不要同时插「空回复」兜底");
});

test("失败但有部分正文：正文照常显示，错误行在下面", () => {
	const v = view({ body: "我查到了这些：", status: "error", error: "Connection error." });
	assert.equal(v.showBubble, true);
	assert.equal(v.showError, true);
	assert.equal(v.errorKind, "network");
	assert.match(v.errorText, /连不上/);
});

test("Codex 额度耗尽：明确中文错误，不让用户重发，也不臆测恢复时间", () => {
	const cases = [
		'429 {"error":{"type":"usage_limit_reached","message":"You have hit your ChatGPT usage limit for gpt-5-codex"}}',
		'{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
		"You have hit your ChatGPT usage limit",
		"Your credit balance is exhausted",
		"billing hard limit reached",
	];
	for (const raw of cases) {
		assert.equal(assistantErrorKind(raw), "quota", `应识别为额度耗尽：${raw}`);
		const text = assistantErrorText(raw);
		assert.match(text, /额度/, `额度错误要说清是额度问题：${text}`);
		assert.doesNotMatch(text, /重发/, `额度耗尽不能只让用户重发：${text}`);
		assert.match(text, /额度恢复|换一个可用模型/, `要给出「等额度恢复 / 换模型」：${text}`);
		assert.doesNotMatch(text, /\d+\s*(秒|分钟|小时|天)后/, `不能臆测恢复时间：${text}`);
	}
});

test("普通 429 rate limit 不能被当成额度耗尽，也不能因为 429 就猜额度", () => {
	assert.equal(assistantErrorKind("429 Too Many Requests: rate_limit_exceeded"), "rate_limit");
	assert.equal(assistantErrorKind("429"), "rate_limit", "只有状态码时按限流，不猜额度");
	assert.match(assistantErrorText("429 rate limit reached"), /^模型服务限流/);
	assert.equal(assistantErrorKind("Request rate limit exceeded"), "rate_limit");
});

test("区分鉴权 / 超时 / 网络 / 上下文 / 服务端 / 未知", () => {
	assert.equal(assistantErrorKind("401 Unauthorized"), "auth");
	assert.equal(assistantErrorKind("403 Forbidden"), "auth");
	assert.equal(assistantErrorKind("Incorrect API key provided"), "auth");
	assert.equal(assistantErrorKind("Request timed out."), "timeout");
	assert.equal(assistantErrorKind("fetch failed"), "network");
	assert.equal(assistantErrorKind("This model's maximum context length is 128000 tokens"), "context");
	assert.equal(assistantErrorKind("503 Service Unavailable"), "server");
	assert.equal(assistantErrorKind("some provider said no"), "unknown");
	assert.equal(assistantErrorKind(""), "unknown");
});

test("本地上下文拦截：先引导就地整理继续，详情保留原文", () => {
	const raw = "本次发送上下文超出模型容量，尚未发送。";
	const v = view({ status: "error", error: raw });
	assert.equal(v.errorKind, "context");
	assert.equal(v.errorText, "上下文超出模型上限：可以先点输入框旁的上下文圆环整理后再继续，或换支持更长上下文的模型（必要时再开新对话）");
	assert.equal(v.errorDetail, raw);
});

test("对象 / 数组错误取受控可读字段，绝不出现 [object Object]", () => {
	assert.equal(assistantErrorKind({ message: "insufficient_quota" }), "quota");
	assert.equal(assistantErrorKind({ error: { message: "Request timed out." } }), "timeout");
	assert.equal(assistantErrorKind({ error: { code: "insufficient_quota", type: "usage_limit_reached" } }), "quota");
	assert.equal(assistantErrorKind([{ message: "Connection error." }]), "network");
	assert.equal(assistantErrorKind({ code: 429, type: "rate_limit" }), "rate_limit");
	const nested = view({ status: "error", error: { error: { message: "You have hit your ChatGPT usage limit" } } });
	assert.equal(nested.errorKind, "quota");
	assert.match(nested.errorText, /额度/);
	for (const e of [undefined, null, "", {}, [], { foo: "bar" }, 0, { nested: { deep: {} } }]) {
		const text = assistantErrorText(e);
		assert.ok(!/undefined|\[object Object\]/.test(text), `错误文案不能露出技术占位：${text}`);
		assert.ok(text.length > 0, "空错误也要说一句");
	}
	assert.match(assistantErrorText({ message: "请求超时" }), /超时/);
	assert.match(assistantErrorText({ foo: "bar" }), /具体原因/, "没有可读字段时说明服务没给原因");
});

test("错误详情：可读、截断、过滤 Key / Bearer / 查询串里的凭据", () => {
	const quota = view({ status: "error", error: { error: { code: "insufficient_quota", message: "You exceeded your current quota" } } });
	assert.match(quota.errorDetail, /insufficient_quota/);
	assert.ok(quota.errorDetail.length <= 401);

	const leaked = assistantErrorDetail("Request failed: Bearer sk-abcdef1234567890 api_key=supersecretvalue https://api.example.com?token=abc123secret");
	assert.ok(!leaked.includes("sk-abcdef1234567890"), `不能泄露 Key：${leaked}`);
	assert.ok(!leaked.includes("supersecretvalue"), `不能泄露查询串凭据：${leaked}`);
	assert.ok(!leaked.includes("abc123secret"), `不能泄露查询串凭据：${leaked}`);
	assert.ok(leaked.length > 0);
});

test("中断且没有正文：也要说一句「已中断」，不是空白", () => {
	const v = view({ status: "interrupted" });
	assert.equal(v.showBubble, true);
	assert.equal(v.showInterrupted, true);
	assert.equal(v.interruptedText, "（已中断）");
	assert.equal(v.showError, false);
	assert.equal(v.showEmpty, false);
});

test("用户主动停止：说「已停止」，不当错误、不当空回复", () => {
	for (const status of ["aborted", "stopped", "cancelled"]) {
		const v = view({ status, error: "aborted by user" });
		assert.equal(v.showBubble, true, `${status} 要有可见说明`);
		assert.equal(v.showInterrupted, true);
		assert.equal(v.interruptedText, "（已停止）");
		assert.equal(v.showError, false, `${status} 不是模型错误`);
		assert.equal(v.showEmpty, false);
	}
});

test("旧记录：done / error / failed 但没有正文、思考、附件 —— 兜底可见", () => {
	for (const status of ["done", "complete", "completed"]) {
		const v = view({ status });
		assert.equal(v.showBubble, true, `${status} 空回合必须有可见说明，不能只剩引用`);
		assert.equal(v.showEmpty, true);
		assert.match(v.emptyText, /未收到回复/);
		assert.match(v.emptyText, /具体原因/);
	}
	// failed / error 走错误行（原因同样是「服务没提供具体原因」），不重复插空回复兜底
	for (const status of ["failed", "error"]) {
		const v = view({ status });
		assert.equal(v.showBubble, true, `${status} 空回合必须有可见说明`);
		assert.equal(v.showError, true);
		assert.match(v.errorText, /具体原因/);
		assert.equal(v.showEmpty, false);
	}
});

test("旧空记录兜底不误插：thinking / 附件 / 工具占位 / 卡片 / 流式 / 正常回复", () => {
	assert.equal(view({ status: "done", thinking: true }).showBubble, false, "只有思考：折叠条占位，不摆空气泡");
	assert.equal(view({ status: "done", thinking: true }).showEmpty, false);
	assert.equal(view({ status: "done", hasAttachments: true }).showBubble, false, "有附件就不是空回复");
	assert.equal(view({ status: "done", hasAttachments: true }).showEmpty, false);
	assert.equal(view({ status: "done", toolOnly: true }).showBubble, false, "工具步骤占位不能冒充空回复");
	assert.equal(view({ status: "done", toolOnly: true }).showEmpty, false);
	assert.equal(view({ status: "streaming" }).showEmpty, false, "流式光标不是空回复");
	assert.equal(view({ status: "done", body: "正常回复" }).showEmpty, false);
});

test("旧记录 done 但带着额度错误：按额度错误显示，不退化成「空回复」", () => {
	const v = view({ status: "done", error: { error: { type: "usage_limit_reached", message: "You have hit your ChatGPT usage limit" } } });
	assert.equal(v.showBubble, true);
	assert.equal(v.showError, true);
	assert.equal(v.errorKind, "quota");
	assert.equal(v.showEmpty, false);
	assert.match(v.errorText, /额度/);
});

test("失败状态但没有可读原因：给「服务没提供具体原因」，而不是空白", () => {
	const v = view({ status: "error", error: {} });
	assert.equal(v.showBubble, true);
	assert.equal(v.showError, true);
	assert.match(v.errorText, /具体原因/);
	assert.equal(v.errorDetail, "");
	assert.equal(v.showEmpty, false);
});

test("streaming / done 的既有行为不变", () => {
	assert.equal(view({ status: "streaming" }).showBubble, true, "流式中且还没有正文、也没有思考：先占位（光标）");
	assert.equal(view({ status: "streaming", thinking: true }).showBubble, false, "流式中、正文为空但已有思考：思考占位，不额外空气泡");
	assert.equal(view({ status: "done", thinking: true }).showBubble, false, "完成但正文为空（只有思考）：不摆空气泡");
});

test("已知错误翻成人话，未知错误保留原文不吞掉", () => {
	assert.match(assistantErrorText("Request timed out."), /^模型服务超时/);
	assert.match(assistantErrorText("fetch failed"), /^连不上模型服务/);
	assert.match(assistantErrorText("401 Incorrect API key provided"), /^模型服务鉴权失败/);
	assert.match(assistantErrorText("429 rate limit reached"), /^模型服务限流/);
	assert.match(assistantErrorText("500 Internal Server Error"), /^模型服务出错了/);
	assert.match(assistantErrorText("maximum context length exceeded"), /^上下文超出模型上限/);
	const other = assistantErrorText("some provider said no");
	assert.match(other, /^some provider said no/, "未知错误必须保留原文");
	assert.match(other, /重发|换模型/);
	assert.match(assistantErrorText(""), /具体原因/);
	assert.ok(assistantErrorText("x".repeat(400)).length < 200, "超长错误要截断，不撑爆界面");
});

test("中转站频率限制 / 冷却：一句中文，带服务给出的恢复时间；原文留在详情", () => {
	const raw = '400 {"error":{"message":"频率限制：deepseek-v4.1-flash per-model cooldown，15:04:53 重置","type":"rate_limit"}}';
	assert.equal(assistantErrorKind(raw), "rate_limit");
	const text = assistantErrorText(raw);
	assert.match(text, /冷却/);
	assert.match(text, /约 15:04:53 恢复/);
	assert.match(assistantErrorDetail(raw), /per-model cooldown/);
	assert.match(assistantErrorText("429 Too Many Requests, please retry after 30 seconds"), /^模型服务限流（请求太频繁），约 30 秒后恢复/);
	assert.match(assistantErrorText("insufficient_quota: quota exceeded, reset at 2026-10-27T00:00:00Z"), /^模型服务的额度已用完，约 \d{1,2}:00:00 恢复/);
});

test("Pi 自动重试：重试中 / 已重试成功显示灰色一行，最终失败保持红色并补重试次数", () => {
	const err = { status: "error", error: "Connection error." };
	const retrying = view({ ...err, retry: { attempt: 2, max: 5 } });
	assert.equal(retrying.retryState, "retrying");
	assert.equal(retrying.retryNote, "网络断了一下，正在第 2 次重试…");
	const retried = view({ ...err, retried: true });
	assert.equal(retried.retryState, "retried");
	assert.equal(retried.retryNote, "网络断了一下，已自动重试");
	assert.equal(retried.showError, true, "错误原文仍在，可展开");
	assert.match(retried.errorDetail, /Connection error/);
	const failed = view({ ...err, retryFailed: 5 });
	assert.equal(failed.retryState, "failed");
	assert.equal(failed.retryNote, "已自动重试 5 次仍失败");
	assert.equal(view(err).retryState, null);
});

test("意外上下文溢出被自动整理接管：柔和过渡且不提示开新对话，普通真溢出照常显示", () => {
	const overflow = { status: "error", error: "This model's maximum context length is 128000 tokens" };

	const recovering = view({ ...overflow, supersededByCompaction: true, compactionRecovering: true });
	assert.equal(recovering.showBubble, true);
	assert.equal(recovering.showError, true);
	assert.equal(recovering.errorKind, "context");
	assert.equal(recovering.compactionState, "recovering");
	assert.equal(recovering.compactionNote, "上下文超出当前模型上限，正在自动整理后继续…");
	assert.doesNotMatch(recovering.errorText, /开个新对话/);
	assert.match(recovering.errorDetail, /maximum context length/);

	const recovered = view({ ...overflow, supersededByCompaction: true, compactionRecovering: false });
	assert.equal(recovered.showBubble, true);
	assert.equal(recovered.showError, true);
	assert.equal(recovered.compactionState, "recovered");
	assert.equal(recovered.compactionNote, "上下文曾超出上限，已自动整理并继续");
	assert.doesNotMatch(recovered.errorText, /开个新对话/);
	assert.match(recovered.errorDetail, /maximum context length/);

	const handedOff = view({ ...overflow, supersededByCompaction: true, compactionRecovering: false, compactionOutcome: "handed_off" });
	assert.equal(handedOff.showBubble, true);
	assert.equal(handedOff.showError, true);
	assert.equal(handedOff.errorKind, "context");
	assert.equal(handedOff.compactionState, "handed_off");
	assert.equal(handedOff.compactionNote, "上下文超出当前模型上限，已转交下方整理卡片处理");
	assert.equal(handedOff.errorText, "上下文超出当前模型上限，已转交下方整理卡片处理");
	assert.doesNotMatch(handedOff.errorText, /开个新对话/);
	assert.match(handedOff.errorDetail, /maximum context length/);

	// compactionRecovering 为真时优先保持 recovering，不提前切到 handed_off
	const stillRecovering = view({ ...overflow, supersededByCompaction: true, compactionRecovering: true, compactionOutcome: "handed_off" });
	assert.equal(stillRecovering.compactionState, "recovering");

	const plain = view(overflow);
	assert.equal(plain.compactionState, null);
	assert.equal(plain.compactionNote, "");
	assert.equal(plain.showError, true);
	assert.equal(plain.errorKind, "context");
	assert.match(plain.errorText, /^上下文超出模型上限：可以先点输入框旁的上下文圆环整理后再继续/);

	// 未被整理接管时，compactionOutcome 单独出现不得抑制红框报错
	const plainWithOutcome = view({ ...overflow, compactionOutcome: "handed_off" });
	assert.equal(plainWithOutcome.compactionState, null);
	assert.match(plainWithOutcome.errorText, /^上下文超出模型上限：可以先点输入框旁的上下文圆环整理后再继续/);
});

test("兼容旧版（beta.93）无 supersededByCompaction 的历史溢出红框：仅紧跟整理卡片或系统整理消息时柔和推断", () => {
	const legacyErr = (extra = {}) => ({
		role: "assistant",
		status: "error",
		content: "",
		meta: { error: "This model's maximum context length is 128000 tokens", ...extra },
	});
	const progressCard = (status) => ({ role: "card", status, content: "", meta: { kind: "compaction-progress" } });
	const sysCompaction = { role: "system", status: "done", content: "对话较长，已自动整理前文", meta: { kind: "compaction" } };

	// 1) 紧跟 compaction-progress（streaming / done / error / interrupted）
	const sStreaming = legacyCompactionFallback(legacyErr(), progressCard("streaming"));
	assert.deepEqual(sStreaming, { supersededByCompaction: true, compactionRecovering: true });
	assert.equal(view({ status: "error", error: legacyErr().meta.error, ...sStreaming }).compactionState, "recovering");

	const sDone = legacyCompactionFallback(legacyErr(), progressCard("done"));
	assert.deepEqual(sDone, { supersededByCompaction: true, compactionRecovering: false, compactionOutcome: "recovered" });
	assert.equal(view({ status: "error", error: legacyErr().meta.error, ...sDone }).compactionState, "recovered");

	const sError = legacyCompactionFallback(legacyErr(), progressCard("error"));
	assert.deepEqual(sError, { supersededByCompaction: true, compactionRecovering: false, compactionOutcome: "handed_off" });
	assert.equal(view({ status: "error", error: legacyErr().meta.error, ...sError }).compactionState, "handed_off");

	const sInterrupted = legacyCompactionFallback(legacyErr(), progressCard("interrupted"));
	assert.deepEqual(sInterrupted, { supersededByCompaction: true, compactionRecovering: false, compactionOutcome: "handed_off" });
	assert.equal(view({ status: "error", error: legacyErr().meta.error, ...sInterrupted }).compactionState, "handed_off");

	// 2) 紧跟 system compaction 完成消息
	const sSys = legacyCompactionFallback(legacyErr(), sysCompaction);
	assert.deepEqual(sSys, { supersededByCompaction: true, compactionRecovering: false, compactionOutcome: "recovered" });
	assert.equal(view({ status: "error", error: legacyErr().meta.error, ...sSys }).compactionState, "recovered");

	// 3) 只有思考标签、无实质正文也满足空正文条件
	const thinkingOnly = { ...legacyErr(), content: "<think>正在分析上下文</think>  " };
	assert.deepEqual(legacyCompactionFallback(thinkingOnly, progressCard("done")), {
		supersededByCompaction: true,
		compactionRecovering: false,
		compactionOutcome: "recovered",
	});

	// 4) 红线：必须严格同时满足 4 条件，不满足时一律返回 null（保持红框报错）
	assert.equal(legacyCompactionFallback(legacyErr(), undefined), null, "无后续消息不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr(), { role: "user", status: "done", content: "重发", meta: {} }), null, "后续不是整理卡片/系统整理消息不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr(), { role: "card", status: "done", content: "", meta: { kind: "approval" } }), null, "非 compaction-progress 卡片不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr(), { role: "system", status: "done", content: "普通通知", meta: {} }), null, "非 compaction 系统消息不能误折叠");
	assert.equal(legacyCompactionFallback({ ...legacyErr(), content: "先列出部分结果" }, progressCard("done")), null, "带正文不能误折叠");
	assert.equal(legacyCompactionFallback({ ...legacyErr(), content: "<think>想一下</think>已有正文" }, progressCard("done")), null, "去思考标签后仍有正文不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr({ attachments: [{ fileId: "f1" }] }), progressCard("done")), null, "带附件不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr({ error: "insufficient_quota" }), progressCard("done")), null, "quota 错误不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr({ error: "Connection error." }), progressCard("done")), null, "network 错误不能误折叠");
	assert.equal(legacyCompactionFallback({ ...legacyErr(), role: "tool" }, progressCard("done")), null, "非 assistant 消息不能误折叠");
	assert.equal(legacyCompactionFallback({ ...legacyErr(), status: "done" }, progressCard("done")), null, "非 error 状态不能误折叠");
	assert.equal(legacyCompactionFallback(legacyErr({ supersededByCompaction: true }), progressCard("done")), null, "已有 supersededByCompaction 时走显式字段");
});

test("思考参数被中转拒绝：优先给出设置引导中文，原文留在可展开详情", () => {
	const effortRaw = "400 Unsupported parameter: 'reasoning_effort' is not supported with this model.";
	const effortView = view({ status: "error", error: effortRaw });
	assert.equal(effortView.showBubble, true);
	assert.equal(effortView.showError, true);
	assert.equal(effortView.errorText, "中转渠道不接受当前思考参数，请前往设置→模型与渠道，关闭思考或调整思考档位。");
	assert.match(effortView.errorDetail, /reasoning_effort/);

	const thinkingObj = { error: { message: "Invalid value for thinking_level: 'high' is not allowed", type: "invalid_request_error" } };
	const thinkingView = view({ status: "error", error: thinkingObj });
	assert.equal(thinkingView.showError, true);
	assert.equal(thinkingView.errorText, "中转渠道不接受当前思考参数，请前往设置→模型与渠道，关闭思考或调整思考档位。");
	assert.match(thinkingView.errorDetail, /thinking_level/);
});
