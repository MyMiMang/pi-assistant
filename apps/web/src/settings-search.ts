/**
 * 全屏设置页纯本地即时搜索元数据与过滤逻辑（零预加载、零网络请求）。
 * 完整覆盖全部 5 组 18 项真实设置入口及中英文高频俗称关键词。
 */

export interface SettingsSearchEntry {
	key: string;
	group: string;
	label: string;
	subtitle: string;
	keywords: readonly string[];
}

export const SETTINGS_SEARCH_META: readonly SettingsSearchEntry[] = [
	{
		key: "models",
		group: "模型与语音",
		label: "模型与渠道",
		subtitle: "管理默认模型、在线服务与本机命令行模型",
		keywords: ["模型", "渠道", "服务商", "中转", "默认模型", "生图", "api", "key", "provider", "channel", "openai", "anthropic", "claude", "codex", "antigravity", "gemini", "opencode", "cli"],
	},
	{
		key: "voice",
		group: "模型与语音",
		label: "语音配置",
		subtitle: "选择语音识别来源，并按需管理本机离线语音",
		keywords: ["语音", "语音识别", "离线识别", "本地语音", "录音", "麦克风", "转写", "voice", "asr", "whisper", "sensevoice", "paraformer"],
	},
	{
		key: "computer",
		group: "电脑",
		label: "助理电脑",
		subtitle: "为助理准备隔离桌面环境、运行方式与空闲休眠",
		keywords: ["助理电脑", "docker", "容器", "桌面", "虚拟机", "linux", "浏览器", "休眠", "vnc", "desktop", "computer", "container"],
	},
	{
		key: "host",
		group: "电脑",
		label: "操作这台电脑",
		subtitle: "控制助理操作本机屏幕与应用的权限档位",
		keywords: ["操作这台电脑", "本机", "权限", "档位", "暂停", "屏幕", "应用授权", "辅助功能", "host", "control", "permission", "tier"],
	},
	{
		key: "memory",
		group: "助理能力",
		label: "记忆",
		subtitle: "管理助理的长期记忆引擎、同步状态与诊断",
		keywords: ["记忆", "长期记忆", "hindsight", "向量", "召回", "诊断", "memory", "embedding"],
	},
	{
		key: "skills",
		group: "助理能力",
		label: "技能库",
		subtitle: "查看、导入与管理可供助理启用的工作技能",
		keywords: ["技能", "技能库", "导入技能", "工作流", "skill", "skills"],
	},
	{
		key: "extensions",
		group: "助理能力",
		label: "扩展（MCP）",
		subtitle: "连接外部工具服务与扩展包，拓展助理能力",
		keywords: ["扩展", "mcp", "插件", "工具服务", "extension", "extensions", "plugin", "server"],
	},
	{
		key: "egress",
		group: "连接",
		label: "固定代理",
		subtitle: "管理多条专属固定代理 IP、防泄露体检与出口锁定，供 Claude 与反重力选用",
		keywords: ["固定代理", "代理", "代理池", "出口", "防泄露", "锁定", "ip", "proxy", "egress", "socks", "http", "claude", "antigravity"],
	},
	{
		key: "channels",
		group: "连接",
		label: "渠道",
		subtitle: "接入飞书、钉钉、企业微信等外部聊天入口",
		keywords: ["渠道", "飞书", "微信", "钉钉", "企业微信", "机器人", "clawbot", "feishu", "wechat", "dingtalk", "wecom", "bot", "channel"],
	},
	{
		key: "email",
		group: "连接",
		label: "邮箱",
		subtitle: "连接收发邮件账号，让助理协助处理往来邮件",
		keywords: ["邮箱", "邮件", "收信", "发信", "授权码", "imap", "smtp", "mail", "email"],
	},
	{
		key: "remote",
		group: "连接",
		label: "远程访问与设备",
		subtitle: "通过加密隧道在手机访问，管理已配对设备与推送",
		keywords: ["远程", "手机", "手机配对", "配对", "二维码", "设备", "推送", "通知", "隧道", "remote", "pair", "qr", "device", "push", "tunnel"],
	},
	{
		key: "entry",
		group: "连接",
		label: "固定地址 / 入口",
		subtitle: "绑定自有域名获得固定网址，告别临时隧道变动",
		keywords: ["固定地址", "入口", "固定网址", "域名", "cloudflare", "tunnel", "rendezvous", "domain", "entry"],
	},
	{
		key: "chat",
		group: "偏好与系统",
		label: "聊天与输入",
		subtitle: "自定义消息发送快捷键与本机输入习惯",
		keywords: ["聊天", "输入", "回车", "换行", "快捷键", "发送", "外链", "浏览器", "enter", "shift", "shortcut", "chat"],
	},
	{
		key: "appearance",
		group: "偏好与系统",
		label: "外观",
		subtitle: "选择界面主题、日夜模式、强调色与显示语言",
		keywords: ["外观", "主题", "皮肤", "深色", "暗色", "浅色", "日夜", "强调色", "语言", "theme", "dark", "light", "appearance", "language"],
	},
	{
		key: "pet",
		group: "偏好与系统",
		label: "桌宠",
		subtitle: "开启桌面宠物、选择形象并调整显示比例",
		keywords: ["桌宠", "宠物", "形象", "比例", "pet", "desktop"],
	},
	{
		key: "usage",
		group: "偏好与系统",
		label: "用量",
		subtitle: "查看各模型与助理的调用次数和费用明细",
		keywords: ["用量", "费用", "花费", "账单", "统计", "token", "cost", "usage", "billing"],
	},
	{
		key: "downloads",
		group: "偏好与系统",
		label: "下载与组件",
		subtitle: "管理本地运行所需的组件、模型权重与安装包",
		keywords: ["下载", "组件", "权重", "安装包", "模型权重", "download", "downloads", "component"],
	},
	{
		key: "about",
		group: "偏好与系统",
		label: "关于与更新",
		subtitle: "查看版本与系统信息、检查更新和沙箱方式",
		keywords: ["关于", "更新", "升级", "版本", "沙箱", "docker", "工作区", "凭据", "about", "update", "version", "sandbox"],
	},
];

const SEARCH_INDEX = new Map<string, string>(
	SETTINGS_SEARCH_META.map((m) => [
		m.key,
		`${m.key} ${m.group} ${m.label} ${m.subtitle} ${m.keywords.join(" ")}`.toLowerCase(),
	]),
);

export interface SearchableSettingsItem {
	key: string;
	label: string;
	subtitle: string;
}

export interface SearchableSettingsGroup<T extends SearchableSettingsItem = SearchableSettingsItem> {
	title: string;
	items: readonly T[];
}

/** 按空白分词做不区分大小写的本地 AND 过滤；空搜索原样返回全部 5 组 18 项。 */
export function filterSettingsGroups<T extends SearchableSettingsItem, G extends SearchableSettingsGroup<T>>(
	groups: readonly G[],
	query: string,
): G[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (!tokens.length) return groups as G[];
	const out: G[] = [];
	for (const g of groups) {
		const matched = g.items.filter((it) => {
			const hay = SEARCH_INDEX.get(it.key) ?? `${it.key} ${g.title} ${it.label} ${it.subtitle}`.toLowerCase();
			return tokens.every((tok) => hay.includes(tok));
		});
		if (matched.length) out.push({ ...g, items: matched });
	}
	return out;
}

/** 返回首个匹配设置项的 key（回车直达用），无匹配时返回 null。 */
export function firstMatchedSettingsKey<T extends SearchableSettingsItem, G extends SearchableSettingsGroup<T>>(
	groups: readonly G[],
	query: string,
): string | null {
	const filtered = filterSettingsGroups(groups, query);
	return filtered[0]?.items[0]?.key ?? null;
}
