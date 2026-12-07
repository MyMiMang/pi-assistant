import { ArrowLeft, BarChart3, Brain, Cat, Download, Globe, Hand, Info, type LucideIcon, Mail, MessagesSquare, Mic, Monitor, MonitorPlay, Palette, Plug, Puzzle, Shield, Wifi } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import { useModalLayer } from "../modal-stack";
import { MemoryHealthDot } from "./MemoryHealthDot";
import { cx } from "./ui";

export interface SettingsNavItem {
	key: string;
	label: string;
	icon: LucideIcon;
	subtitle: string;
}

export interface SettingsNavGroup {
	title: string;
	items: readonly SettingsNavItem[];
}

/** 设置导航：18 项分 5 组（仍是一层点击，不变二级树）。旧 key / 深链全部保留。 */
export const SETTINGS_GROUPS: readonly SettingsNavGroup[] = [
	{
		title: "模型与语音",
		items: [
			{ key: "models", label: "模型与渠道", icon: Monitor, subtitle: "管理默认模型、在线服务与本机命令行模型" },
			{ key: "voice", label: "语音配置", icon: Mic, subtitle: "选择语音识别来源，并按需管理本机离线语音" },
		],
	},
	{
		title: "电脑",
		items: [
			{ key: "computer", label: "助理电脑", icon: MonitorPlay, subtitle: "为助理准备隔离桌面环境、运行方式与空闲休眠" },
			{ key: "host", label: "操作这台电脑", icon: Hand, subtitle: "控制助理操作本机屏幕与应用的权限档位" },
		],
	},
	{
		title: "助理能力",
		items: [
			{ key: "memory", label: "记忆", icon: Brain, subtitle: "管理助理的长期记忆引擎、同步状态与诊断" },
			{ key: "skills", label: "技能库", icon: Puzzle, subtitle: "查看、导入与管理可供助理启用的工作技能" },
			{ key: "extensions", label: "扩展（MCP）", icon: Plug, subtitle: "连接外部工具服务与扩展包，拓展助理能力" },
		],
	},
	{
		title: "连接",
		items: [
			{ key: "egress", label: "固定代理", icon: Shield, subtitle: "管理多条专属固定代理 IP、防泄露体检与出口锁定，供 Claude 与反重力选用" },
			{ key: "channels", label: "渠道", icon: MessagesSquare, subtitle: "接入飞书、钉钉、企业微信等外部聊天入口" },
			{ key: "email", label: "邮箱", icon: Mail, subtitle: "连接收发邮件账号，让助理协助处理往来邮件" },
			{ key: "remote", label: "远程访问与设备", icon: Wifi, subtitle: "通过加密隧道在手机访问，管理已配对设备与推送" },
			{ key: "entry", label: "固定地址 / 入口", icon: Globe, subtitle: "绑定自有域名获得固定网址，告别临时隧道变动" },
		],
	},
	{
		title: "偏好与系统",
		items: [
			{ key: "chat", label: "聊天与输入", icon: MessagesSquare, subtitle: "自定义消息发送快捷键与本机输入习惯" },
			{ key: "appearance", label: "外观", icon: Palette, subtitle: "选择界面主题、日夜模式、强调色与显示语言" },
			{ key: "pet", label: "桌宠", icon: Cat, subtitle: "开启桌面宠物、选择形象并调整显示比例" },
			{ key: "usage", label: "用量", icon: BarChart3, subtitle: "查看各模型与助理的调用次数和费用明细" },
			{ key: "downloads", label: "下载与组件", icon: Download, subtitle: "管理本地运行所需的组件、模型权重与安装包" },
			{ key: "about", label: "关于与更新", icon: Info, subtitle: "查看版本与系统信息、检查更新和沙箱方式" },
		],
	},
];

/** 旧深链别名：`?settings=model` 仍指向模型与渠道页。 */
export const SETTINGS_ALIAS: Record<string, string> = { model: "models" };

const SETTINGS_BY_KEY = new Map<string, SettingsNavItem>(
	SETTINGS_GROUPS.flatMap((g) => g.items.map((it) => [it.key, it] as const)),
);

/** 全屏左右双栏设置外壳：复用全局弹窗栈（Esc 不穿透子弹窗 / 气泡），兼容所有主题、桌面端与 390px 手机端。 */
export function SettingsShell({
	activeKey,
	onSelect,
	onClose,
	children,
}: {
	activeKey: string | null;
	onSelect: (key: string) => void;
	onClose: () => void;
	children: ReactNode;
}) {
	useModalLayer(!!activeKey, onClose);
	if (!activeKey) return null;
	const currentItem = SETTINGS_BY_KEY.get(activeKey);
	return createPortal(
		<div
			data-testid="settings-dialog"
			role="dialog"
			aria-modal="true"
			aria-label={t("设置")}
			className="pa-settings-page fixed inset-x-0 top-0 z-50 flex h-[var(--pa-vvh)] w-full flex-col overflow-hidden overscroll-contain bg-bg text-fg sm:flex-row"
		>
			<aside className="pa-settings-side safe-top flex shrink-0 flex-col border-b border-line bg-side sm:h-full sm:w-60 sm:border-r sm:border-b-0">
				<div className="flex h-12 shrink-0 items-center justify-between px-3 sm:h-auto sm:px-3 sm:pt-3.5 sm:pb-2">
					<button
						type="button"
						data-testid="settings-back"
						onClick={onClose}
						className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium text-mut transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
					>
						<ArrowLeft size={16} className="shrink-0" />
						<span>{t("返回对话")}</span>
					</button>
					<span className="text-sm font-semibold sm:hidden">{t("设置")}</span>
					<span aria-hidden className="w-16 sm:hidden" />
				</div>
				<nav
					data-testid="settings-nav"
					aria-label={t("设置")}
					className="pa-sm-scrollbar-thin flex shrink-0 gap-1 overflow-x-auto px-2 pb-2 [scrollbar-width:none] sm:min-h-0 sm:flex-1 sm:flex-col sm:gap-0.5 sm:overflow-x-visible sm:overflow-y-auto sm:px-2.5 sm:pb-4 sm:[scrollbar-gutter:stable]"
				>
					{SETTINGS_GROUPS.map((g) => (
						<Fragment key={g.title}>
							{/* 分组标题只在桌面侧栏显示；手机上保持横向滚动的单排，不造双重 nav */}
							<div className="hidden px-3 pt-3 pb-1 text-[11px] font-medium text-mut2 sm:block" data-settings-group={g.title}>
								{t(g.title)}
							</div>
							{g.items.map(({ key: k, label, icon: Icon }) => (
								<button
									key={k}
									type="button"
									aria-current={activeKey === k ? "page" : undefined}
									data-tab={k}
									onClick={() => onSelect(k)}
									className={cx(
										"flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
										activeKey === k ? "bg-accent-soft font-medium text-accent" : "text-mut hover:bg-hover hover:text-fg",
									)}
								>
									<Icon size={16} className="shrink-0" />
									{/* 预留加粗后的宽度：选中时字变粗也不会把后面的标签挤动（手机上横排时） */}
									<span className="grid">
										<span aria-hidden className="invisible col-start-1 row-start-1 font-medium">{t(label)}</span>
										<span className="col-start-1 row-start-1">{t(label)}</span>
									</span>
									{k === "memory" && <MemoryHealthDot />}
								</button>
							))}
						</Fragment>
					))}
				</nav>
			</aside>
			<div
				key={activeKey}
				data-testid="settings-content"
				className="pa-settings-main scrollbar-thin min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain bg-bg [scrollbar-gutter:stable]"
			>
				<div className="safe-bottom mx-auto w-full max-w-[980px] px-4 py-5 sm:px-10 sm:py-8">
					{currentItem && (
						<header className="mb-6 border-b border-line pb-4">
							<h1 className="pa-settings-h1 text-[22px] font-semibold tracking-tight text-fg">{t(currentItem.label)}</h1>
							<p className="mt-1 text-xs leading-relaxed text-mut">{currentItem.subtitle}</p>
						</header>
					)}
					{children}
				</div>
			</div>
		</div>,
		document.body,
	);
}
