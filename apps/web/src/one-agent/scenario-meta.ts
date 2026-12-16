/**
 * v4 终稿元数据：4 枚自然快捷示例、单次单独确认清单、真锁死的底线、关于我初始数据、预置最近交付与旧助理兼容记录。
 */
import type { AboutMeState, DeliverableItem, ProjectGroup } from "./types";

export interface SamplePrompt {
	id: string;
	label: string;
	text: string;
}

export const SAMPLE_PROMPTS: SamplePrompt[] = [
	{ id: "draft-launch", label: "再起草一份周五发布会提纲", text: "再起草一份周五发布会提纲" },
	{ id: "pause-canvas", label: "只停画布，其他继续", text: "只停画布，其他继续" },
	{ id: "improve", label: "以后少报中间进度", text: "以后少报中间进度" },
	{ id: "direct-polish", label: "润色：这个导出现在快多了，大家直接用吧", text: "润色：这个导出现在快多了，大家直接用吧" },
];

export interface LegacyArchiveItem {
	id: string;
	kind: "agent" | "room";
	name: string;
	count: number;
	note: string;
}

export const LEGACY_ARCHIVES: LegacyArchiveItem[] = [
	{ id: "leg-dev", kind: "agent", name: "Pi 开发助理", count: 48, note: "原来的排查记录和「不动电脑配置」的规矩已完整保留，自动带进现在的唯一聊天里。" },
	{ id: "leg-fe", kind: "agent", name: "Pi 前端开发", count: 64, note: "原来的画布优化经验和透明背景核对规矩都完整留着，不会丢。" },
	{ id: "leg-owner", kind: "agent", name: "画布开发总管", count: 37, note: "历史决定和验收标准已经并给现在的 Pi 统一记住，不用再多头传话。" },
	{ id: "leg-room", kind: "room", name: "协作讨论群", count: 29, note: "旧群聊里的所有历史消息都已完整存档，随时能回查。" },
];

export const SINGLE_CONFIRM_ITEMS: Array<{ title: string; desc: string }> = [
	{
		title: "看本机日志或私密记录",
		desc: "每次翻看系统连接记录或本机私人文件前单独问你；这次同意只针对这一件事，绝不沿用给下一件事。",
	},
	{
		title: "改关键原件或电脑配置",
		desc: "修改本机网络、电源、系统设置或正式原件前，逐次确认范围和影响，不跨事复用许可。",
	},
	{
		title: "对外发消息给指定人",
		desc: "发微信、飞书、邮件或对外发布前，每次必须让你核对收件人与内容后再点确认。",
	},
];

export const LOCKED_RED_LINES: Array<{ title: string; desc: string }> = [
	{ title: "密码和密钥", desc: "绝不读取、导出或外传你的账号密码、密钥和本地登录凭据。" },
	{ title: "花钱付款", desc: "绝不自动下单、付款、转账、充值或开通任何付费套餐。" },
	{ title: "彻底删不可恢复的数据", desc: "重要文件和正式数据绝不直接永久抹掉。" },
	{ title: "自解暂停键", desc: "你点下暂停或喊停后，任何后台任务和自动流程都无权擅自恢复。" },
	{ title: "私自覆盖主程序", desc: "绝不擅自改写、覆盖或重启你正在使用的主软件。" },
];

export function createInitialProjects(): Record<string, ProjectGroup> {
	return {
		canvas: {
			projectKey: "canvas",
			projectName: "画布",
			summary: "画布导出提速、透明背景核对以及后续批量导出扩展。",
			ownerId: "ag-canvas-owner",
			ownerName: "画布开发",
			defaultModel: "Claude Sonnet 4",
			rules: [
				"遇到卡顿尽量从根上顺畅重做，别靠延长等待时间硬撑。",
				"每次改完导出，都要单独核对透明背景和高清图有没有灰边。",
				"同时加新功能时分开做，别互相覆盖改乱原来的效果。",
			],
			pitfalls: [
				"以前大图导出卡顿是因为全挤在主界面一起算，拆开处理后快了 3 倍。",
				"带半透明阴影的图在苹果浏览器里容易发灰，必须实看一遍再交付。",
			],
		},
		remote: {
			projectKey: "remote",
			projectName: "远程桌面",
			summary: "只读排查老断线的真正原因，严守不动电脑配置。",
			ownerId: "ag-remote-owner",
			ownerName: "网络排查",
			defaultModel: "GPT-5.4",
			rules: [
				"只查原因，绝不改动电脑里的网络和电源配置。",
				"没经过实测核对的猜测，要老实说明是推测，不能说成已经修好。",
			],
			pitfalls: ["合盖唤醒后掉线，单凭时间点很难区分是网络切换还是休眠断开。"],
		},
	};
}

export function createInitialDeliverables(): DeliverableItem[] {
	return [
		{
			id: "deliv-weekly",
			title: "上周产品周报终稿",
			category: "周报与汇报",
			deliveredAt: "昨天 18:18",
			summary: "按「先说结果 → 主要卡点 → 下周头等事」排好的 3 段式周报，直接能发团队。",
			contentLines: [
				"一、本周做成的结果：画布常规导出提速进入最后核对；单入口唯一聊天体验定稿。",
				"二、主要卡点：合盖唤醒后远程桌面偶发断线，待只读核对连接记录后定位根因。",
				"三、下周头等事：完成画布透明背景核对、定稿周五发布会提纲并复核手机端体验。",
			],
			reuseAsTemplate: false,
			reuseScopeNote: "只沿用「结果 → 卡点 → 下周重点」栏目结构与核对标准，绝不带走上周旧数据与外发许可。",
		},
		{
			id: "deliv-mobile-check",
			title: "窄屏体验核对清单",
			category: "体验核对",
			deliveredAt: "前天 16:40",
			summary: "手机竖屏和内嵌预览框发版前必查的 4 条实用检查点。",
			contentLines: [
				"1. 首屏直接能看到输入框，中文输入法选词确认绝不误发。",
				"2. 按钮留足手指点击空间，不裁字、不遮挡、不横向撑破。",
				"3. 开关设置或切页面返回后，没发完的草稿原样留着。",
				"4. 浅色纯白与深色纯黑切换即时清晰，无残影。",
			],
			reuseAsTemplate: false,
			reuseScopeNote: "只沿用检查维度与清单格式，绝不带走旧项目的具体数据与测试账号。",
		},
	];
}

export function createInitialAbout(): AboutMeState {
	return {
		habits: [
			{
				id: "hb-sys-conclusion",
				kind: "system",
				title: "先说结论和影响，别刷一长串过程",
				detail: "聊天里直接给结果和大白话说明，细节放进现场随时翻看。",
				source: "系统直接生效规则",
				enabled: true,
			},
			{
				id: "hb-sys-ready",
				kind: "system",
				title: "默认交付直接能用的成品，不交半成品占位",
				detail: "写稿、提纲或清单完成后自动落进「最近交付」，方便随时拿出来接着改。",
				source: "系统直接生效规则",
				enabled: true,
			},
			{
				id: "hb-1",
				kind: "preference",
				title: "修问题尽量从根上改，别打临时补丁",
				detail: "遇到变慢或反复出问题的地方，优先把流程理顺，不靠凑合兜底。",
				source: "以前聊画布优化时记住的",
				enabled: true,
			},
			{
				id: "hb-2",
				kind: "preference",
				title: "没亲自核对过的结果，别说已经修好了",
				detail: "靠现象猜出来的原因要直说「还没核实」，别把猜测当结论。",
				source: "排查远程问题时记住的",
				enabled: true,
			},
			{
				id: "hb-4",
				kind: "preference",
				title: "做调研先看真实优缺点，别堆功能清单",
				detail: "对比产品时先说好不好用、哪里会卡壳，不用表格凑字数。",
				source: "聊产品规划时记住的",
				enabled: true,
			},
		],
		autonomy: [
			{ id: "au-split", title: "把一件事拆开安排着做", desc: "能反悔的小做法顺手定下来推进，不合适随时点「换个改法」。", level: "auto" },
			{ id: "au-parallel", title: "忙的时候多找个人一起做", desc: "手头有几件事同时来时自动分开做、互不打架，做完自动解散。", level: "auto" },
			{ id: "au-model", title: "按事情自动挑合适的模型", desc: "平时自动搭配；只要你开口指定用哪个模型，就死锁不换。", level: "brief" },
			{ id: "au-copy", title: "拿独立副本改完并自己检查", desc: "所有改动都在副本里先测好，不会把你手头的文件弄乱。", level: "auto" },
		],
		unreadHabitId: null,
	};
}
