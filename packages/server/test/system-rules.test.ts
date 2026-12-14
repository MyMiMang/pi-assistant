import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_CAPABILITIES_MAP, SYSTEM_RULES, USER_TALK_RULE } from "../src/agent-runtime/system-rules.ts";

test("跟用户说话的规矩：单聊 / 群聊 / 后台共用的系统规则里都有，只管写给用户看的话", () => {
	const rules = SYSTEM_RULES("小助", "/tmp/ws", "");
	assert.ok(rules.includes(USER_TALK_RULE), "所有会话共用的系统规则里带上说话方式");
	assert.ok(SYSTEM_RULES("小助", "/tmp/ws", "", true).includes(USER_TALK_RULE), "完全权限档位也带上");
	// 只管对用户说的话，不影响思考、工具调用和给帮手 / 成员的交代
	assert.match(USER_TALK_RULE, /只管你最后写给用户看的话/);
	assert.match(USER_TALK_RULE, /思考、调用工具、写文件、给帮手或其他成员交代任务时照常用精确、专业的表达/);
	// 核心要求：先想清楚、先说结论、不甩工具名和代码、不打官腔、汇报三件事
	for (const re of [/开口前先想清楚/, /先说结论/, /不要出现工具名、函数名/, /不打官腔/, /做到哪了、接下来做什么、需要用户做什么/]) assert.match(USER_TALK_RULE, re);
});

test("功能地图：已注入系统规则，按设置里的真实入口指路且保持精简", () => {
	const rules = SYSTEM_RULES("小助", "/tmp/ws", "");
	assert.ok(rules.includes(APP_CAPABILITIES_MAP), "系统规则里带上功能地图");
	// 内置能力说清楚「默认生效」
	for (const kw of ["默认生效", "跨助理委派", "建群协作", "临时帮手", "长期记忆", "定时任务", "技能库", "文件交付", "内置浏览器", "助理电脑", "操作本人电脑"]) assert.ok(APP_CAPABILITIES_MAP.includes(kw), `缺能力：${kw}`);
	// 设置页真实分组与子项入口（对照 apps/web/src/components/SettingsShell.tsx）
	for (const kw of ["左右两栏", "模型与语音", "模型与渠道", "多账号", "语音配置", "电脑", "助理电脑", "操作这台电脑", "助理能力", "记忆", "技能库", "扩展（MCP）", "连接", "固定代理", "渠道", "邮箱", "远程访问与设备", "固定地址 / 入口", "偏好与系统", "聊天与输入", "外观", "桌宠", "用量", "下载与组件", "关于与更新"]) assert.ok(APP_CAPABILITIES_MAP.includes(kw), `缺入口：${kw}`);
	// 不编造入口
	assert.match(APP_CAPABILITIES_MAP, /不确定的入口先核实再回答，不编造/);
	// 精简：控制在 600 字以内
	assert.ok(APP_CAPABILITIES_MAP.length <= 600, `功能地图过长：${APP_CAPABILITIES_MAP.length} 字`);
});

test("自动继续不能空口承诺；持久等待不受免打扰限制", () => {
	for (const full of [false, true]) {
		const rules = SYSTEM_RULES("小助", "/tmp/ws", "", full).join("\n");
		assert.match(rules, /spawn_subagent.*agent_delegate.*task_wait.*严禁声称.*已安排自动继续.*后台在开发.*不用再提醒我/);
		assert.match(rules, /task_wait，不受免打扰限制.*followup_schedule 受主动性和免打扰限制/);
	}
});
