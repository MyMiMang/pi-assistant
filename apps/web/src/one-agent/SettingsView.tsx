/**
 * 全屏左右两栏设置工作台：
 * - 完整复用零网络依赖的 ../settings-search.ts（5 组 18 项真实配置与即时搜索）。
 * - 外观（纯白/纯黑、阅读密度）与发送快捷键真生效。
 * - 将「旧助理与群聊（已无损保留）」收在设置内部底部，不占主侧栏空间。
 */
import { ArrowLeft, Bot, History, Moon, Search, Sun, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	SETTINGS_SEARCH_META,
	filterSettingsGroups,
	firstMatchedSettingsKey,
	type SearchableSettingsGroup,
	type SettingsSearchEntry,
} from "../settings-search";
import { OaTip } from "./PiBrand";
import { LEGACY_ARCHIVES } from "./scenario";
import type { DensityMode, SendShortcut, ThemeMode } from "./types";

interface SettingsViewProps {
	section: string;
	themeMode: ThemeMode;
	density: DensityMode;
	sendShortcut: SendShortcut;
	isNarrow: boolean;
	onSelectSection: (key: string) => void;
	onThemeModeChange: (mode: ThemeMode) => void;
	onDensityChange: (density: DensityMode) => void;
	onSendShortcutChange: (shortcut: SendShortcut) => void;
	onClose: () => void;
}

const PREVIEW_CAPABILITIES: Record<string, { role: string; highlights: string[]; boundaryNote: string }> = {
	models: {
		role: "统一管理在线模型渠道、多账号池，以及 Codex / Claude Code / OpenCode / Antigravity 等本机编程工具。",
		highlights: [
			"平时按任务自动选合适的模型；你在聊天里只要指定某模型（例如「画布这次只用 Gemini 4 Neon」），就会锁死不偷换。",
			"各本机编程工具保留各自上下文窗口和独立账号池。",
		],
		boundaryNote: "当前演示未接入真实 API Key 或登录态。",
	},
	voice: {
		role: "选择语音识别来源，并按需管理本机离线语音权重，支持边说边转文字。",
		highlights: ["支持在线转写与本机离线识别，默认不请求麦克风权限。"],
		boundaryNote: "当前演示不采集麦克风或下载离线权重。",
	},
	computer: {
		role: "为后台干活的帮手准备隔离桌面与内置浏览器，随时能看实时画面并一键接手操作。",
		highlights: ["隔离环境按需开启、空闲自动休眠。"],
		boundaryNote: "当前演示展示模拟实时画面，未启动真实容器。",
	},
	host: {
		role: "控制 Pi 操作你本机屏幕与应用的权限档位、应用白名单与紧急暂停。",
		highlights: ["密码密钥、花真钱与暂停键永远由系统锁死，任何情况下都改不了。"],
		boundaryNote: "当前演示不读取本机屏幕、不修改电脑配置。",
	},
	memory: {
		role: "管理长期记忆引擎与核验草稿，让你随时查看、改写和删掉 Pi 记住的事。",
		highlights: ["个人习惯和每件事记下来的规矩分开存放，互不混乱。"],
		boundaryNote: "当前演示全部数据仅在页面内存里，刷新即重新开始。",
	},
	channels: {
		role: "接入微信、飞书、钉钉、企业微信等外部聊天入口，手机电脑共用同一个 Pi。",
		highlights: [
			"核验本人身份：外部消息进来先确认是本人账号，未验证的发送者不能动你的任务或读取私密记录。",
			"群聊单独隔离：外部群聊只看群里允许共享的内容，绝不把私聊里的个人习惯或本机隐私带进群里。",
		],
		boundaryNote: "当前演示未连外网，不会对外发任何消息。",
	},
};

function buildAllGroups(): SearchableSettingsGroup<SettingsSearchEntry>[] {
	const order: string[] = [];
	const map = new Map<string, SettingsSearchEntry[]>();
	for (const entry of SETTINGS_SEARCH_META) {
		if (!map.has(entry.group)) {
			order.push(entry.group);
			map.set(entry.group, []);
		}
		map.get(entry.group)!.push(entry);
	}
	return order.map((title) => ({ title, items: map.get(title)! }));
}

const ALL_GROUPS = buildAllGroups();
const LEGACY_KEY = "__legacy_archives__";

export function SettingsView({
	section,
	themeMode,
	density,
	sendShortcut,
	isNarrow,
	onSelectSection,
	onThemeModeChange,
	onDensityChange,
	onSendShortcutChange,
	onClose,
}: SettingsViewProps) {
	const [query, setQuery] = useState("");
	const [mobileStep, setMobileStep] = useState<"nav" | "detail">("nav");
	const closeBtnRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);

	const filtered = useMemo(() => filterSettingsGroups(ALL_GROUPS, query), [query]);
	const isLegacy = section === LEGACY_KEY;
	const currentEntry = useMemo(
		() => SETTINGS_SEARCH_META.find((m) => m.key === section) ?? SETTINGS_SEARCH_META[0],
		[section],
	);

	useEffect(() => {
		requestAnimationFrame(() => closeBtnRef.current?.focus());
	}, []);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			if (query.trim()) {
				setQuery("");
				searchRef.current?.focus();
				return;
			}
			if (isNarrow && mobileStep === "detail") {
				setMobileStep("nav");
				return;
			}
			onClose();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [query, isNarrow, mobileStep, onClose]);

	const handlePick = (key: string) => {
		onSelectSection(key);
		if (isNarrow) setMobileStep("detail");
	};

	const renderBody = () => {
		if (isLegacy) {
			return (
				<div className="oa-stack" data-testid="oa-settings-legacy-body">
					<div className="oa-setting-card">
						<p className="oa-prose">
							你以前创建过的单个助理和协作群聊全都完整留着，一条聊天记录也没丢；以前记下的规矩会自动带进现在的对话里。
						</p>
					</div>
					{LEGACY_ARCHIVES.map((item) => (
						<div key={item.id} className="oa-setting-card">
							<div className="oa-setting-row-head">
								<div className="oa-legacy-head">
									{item.kind === "room" ? <Users size={14} aria-hidden="true" /> : <Bot size={14} aria-hidden="true" />}
									<span className="oa-setting-name">{item.name}</span>
									<span className="oa-soft-tag">{item.kind === "room" ? "旧群聊" : "旧助理"}</span>
								</div>
								<span className="oa-prose-muted">保留 {item.count} 条历史记录</span>
							</div>
							<p className="oa-prose-muted">{item.note}</p>
						</div>
					))}
				</div>
			);
		}

		if (currentEntry.key === "appearance") {
			return (
				<div className="oa-stack">
					<div className="oa-setting-card">
						<div className="oa-setting-row-head">
							<div>
								<div className="oa-setting-name">日夜模式</div>
								<p className="oa-setting-desc">纯白浅色与纯黑深色即时切换。</p>
							</div>
							<div className="oa-seg" role="radiogroup" aria-label="日夜模式">
								<button
									type="button"
									role="radio"
									aria-checked={themeMode === "light"}
									className={`oa-seg-btn${themeMode === "light" ? " is-active" : ""}`}
									onClick={() => onThemeModeChange("light")}
									data-testid="oa-theme-light"
								>
									<Sun size={14} aria-hidden="true" />
									<span>浅色</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={themeMode === "dark"}
									className={`oa-seg-btn${themeMode === "dark" ? " is-active" : ""}`}
									onClick={() => onThemeModeChange("dark")}
									data-testid="oa-theme-dark"
								>
									<Moon size={14} aria-hidden="true" />
									<span>深色</span>
								</button>
							</div>
						</div>
					</div>

					<div className="oa-setting-card">
						<div className="oa-setting-row-head">
							<div>
								<div className="oa-setting-name">阅读密度</div>
								<p className="oa-setting-desc">按屏幕大小调节留白松紧。</p>
							</div>
							<div className="oa-seg" role="radiogroup" aria-label="阅读密度">
								<button
									type="button"
									role="radio"
									aria-checked={density === "comfortable"}
									className={`oa-seg-btn${density === "comfortable" ? " is-active" : ""}`}
									onClick={() => onDensityChange("comfortable")}
									data-testid="oa-density-comfortable"
								>
									<span>舒展</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={density === "compact"}
									className={`oa-seg-btn${density === "compact" ? " is-active" : ""}`}
									onClick={() => onDensityChange("compact")}
									data-testid="oa-density-compact"
								>
									<span>紧凑</span>
								</button>
							</div>
						</div>
					</div>
				</div>
			);
		}

		if (currentEntry.key === "chat") {
			return (
				<div className="oa-stack">
					<div className="oa-setting-card">
						<div className="oa-setting-row-head">
							<div>
								<div className="oa-setting-name">发送快捷键</div>
								<p className="oa-setting-desc">随时切换回车发消息还是换行，中文输入法选词确认始终不会误发。</p>
							</div>
							<div className="oa-seg" role="radiogroup" aria-label="发送快捷键">
								<button
									type="button"
									role="radio"
									aria-checked={sendShortcut === "enter"}
									className={`oa-seg-btn${sendShortcut === "enter" ? " is-active" : ""}`}
									onClick={() => onSendShortcutChange("enter")}
									data-testid="oa-shortcut-enter"
								>
									<span>Enter 发送</span>
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={sendShortcut === "shift-enter"}
									className={`oa-seg-btn${sendShortcut === "shift-enter" ? " is-active" : ""}`}
									onClick={() => onSendShortcutChange("shift-enter")}
									data-testid="oa-shortcut-shift-enter"
								>
									<span>Shift+Enter 发送</span>
								</button>
							</div>
						</div>
					</div>
				</div>
			);
		}

		const info = PREVIEW_CAPABILITIES[currentEntry.key];
		return (
			<div className="oa-stack">
				<div className="oa-setting-card">
					<p className="oa-prose">{info ? info.role : currentEntry.subtitle}</p>
					{info && (
						<ul className="oa-plain-list">
							{info.highlights.map((h, i) => (
								<li key={i}>{h}</li>
							))}
						</ul>
					)}
					<p className="oa-prose-muted">{info ? info.boundaryNote : "接入正式后端后可在这里查看与修改对应设置。"}</p>
				</div>
			</div>
		);
	};

	const showNav = !isNarrow || mobileStep === "nav";
	const showDetail = !isNarrow || mobileStep === "detail";

	return (
		<div className="oa-settings-shell" role="dialog" aria-modal="true" aria-label="设置" data-testid="oa-settings-page">
			{showNav && (
				<aside className="oa-settings-nav" aria-label="设置导航">
					<div className="oa-settings-nav-head">
						<button ref={closeBtnRef} type="button" className="oa-back-btn" onClick={onClose} data-testid="oa-settings-back">
							<ArrowLeft size={15} aria-hidden="true" />
							<span>返回对话</span>
						</button>
						<OaTip label="查看设置说明">完整保留 5 组 18 项真实设置位置，并把旧助理与群聊无损兼容记录收在底部；外观和快捷键可即时切换。</OaTip>
					</div>

					<div className="oa-settings-search-wrap">
						<Search size={14} className="oa-search-ic" aria-hidden="true" />
						<input
							ref={searchRef}
							type="text"
							className="oa-settings-search"
							placeholder="搜索 18 项设置…"
							aria-label="搜索设置"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && query.trim()) {
									const hit = firstMatchedSettingsKey(ALL_GROUPS, query);
									if (hit) handlePick(hit);
								}
							}}
							data-testid="oa-settings-search"
						/>
						{query && (
							<button
								type="button"
								className="oa-search-clear"
								aria-label="清空搜索"
								onClick={() => {
									setQuery("");
									searchRef.current?.focus();
								}}
							>
								<X size={13} aria-hidden="true" />
							</button>
						)}
					</div>

					<div className="oa-settings-groups">
						{filtered.length === 0 ? (
							<div className="oa-empty-note">
								<p>没有找到匹配的设置项</p>
								<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={() => setQuery("")}>
									<span>清空搜索</span>
								</button>
							</div>
						) : (
							filtered.map((group) => (
								<div key={group.title} className="oa-settings-group">
									<div className="oa-settings-group-title">{group.title}</div>
									<div className="oa-settings-group-list" role="list">
										{group.items.map((item) => {
											const active = !isLegacy && item.key === currentEntry.key;
											return (
												<button
													key={item.key}
													type="button"
													role="listitem"
													className={`oa-settings-item${active ? " is-active" : ""}`}
													aria-current={active ? "page" : undefined}
													onClick={() => handlePick(item.key)}
													data-testid={`oa-settings-nav-${item.key}`}
												>
													<span className="oa-trunc">{item.label}</span>
												</button>
											);
										})}
									</div>
								</div>
							))
						)}

						{!query.trim() && (
							<div className="oa-settings-legacy-entry">
								<button
									type="button"
									className={`oa-settings-item-legacy${isLegacy ? " is-active" : ""}`}
									aria-current={isLegacy ? "page" : undefined}
									onClick={() => handlePick(LEGACY_KEY)}
									data-testid="oa-settings-nav-legacy"
								>
									<History size={14} aria-hidden="true" />
									<span className="oa-trunc">旧助理与群聊</span>
									<span className="oa-legacy-kept">已保留</span>
								</button>
							</div>
						)}
					</div>
				</aside>
			)}

			{showDetail && (
				<section className="oa-settings-content" aria-label={isLegacy ? "旧助理与群聊" : currentEntry.label} data-testid="oa-settings-content">
					<div className="oa-settings-content-inner">
						{isNarrow && (
							<div className="oa-settings-mobile-bar">
								<button type="button" className="oa-back-btn" onClick={() => setMobileStep("nav")} data-testid="oa-settings-mobile-back">
									<ArrowLeft size={15} aria-hidden="true" />
									<span>全部分类</span>
								</button>
								<button type="button" className="oa-btn-ghost oa-btn-sm" onClick={onClose}>
									<span>返回对话</span>
								</button>
							</div>
						)}
						<div className="oa-settings-crumb">{isLegacy ? "历史兼容" : currentEntry.group}</div>
						<h1 className="oa-settings-h1">{isLegacy ? "旧助理与群聊（已无损保留）" : currentEntry.label}</h1>
						<p className="oa-lead">{isLegacy ? "你以前用过的多助理单聊和群聊都完整留在这里，不会丢任何一条历史消息。" : currentEntry.subtitle}</p>
						{renderBody()}
					</div>
				</section>
			)}
		</div>
	);
}
