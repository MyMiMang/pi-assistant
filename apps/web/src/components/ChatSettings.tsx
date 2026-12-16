import { useEffect, useState } from "react";
import { api } from "../api";
import {
	LINK_OPEN_MODE_OPTIONS,
	setOpenLinksInBuiltIn,
	useOpenLinksInBuiltIn,
} from "../browser-links";
import { CHAT_SETTINGS_KEY, SEND_SHORTCUT_OPTIONS, setSendShortcut, useSendShortcut } from "../composer";
import { useStore } from "../store";
import { Button, ErrorBox, Help } from "./ui";

const ENTRY_MODE_OPTIONS = [
	{ value: "classic" as const, label: "经典多助理模式（默认）", testId: "one-agent-mode-classic" },
	{ value: "live" as const, label: "唯一终身主会话（新版入口）", testId: "one-agent-mode-live" },
];

/**
 * 设置 › 聊天与输入（导航 key = composer.ts 的 CHAT_SETTINGS_KEY = "chat"，深链 `?settings=chat`）。
 * 含「对话入口模式」「发送快捷键」与「聊天网页链接打开方式」。
 */
export function ChatSettings() {
	const shortcut = useSendShortcut();
	const openInBuiltIn = useOpenLinksInBuiltIn();
	const linkMode = openInBuiltIn ? "builtin" : "system";
	const oneAgentEnabled = useStore((s) => s.oneAgentEnabled);
	const [entryBusy, setEntryBusy] = useState(false);
	const [entryErr, setEntryErr] = useState("");

	useEffect(() => {
		if (oneAgentEnabled === null) void useStore.getState().loadOneAgentConfig();
	}, [oneAgentEnabled]);

	const setEntryMode = async (enabled: boolean) => {
		if (entryBusy || !!oneAgentEnabled === enabled) return;
		setEntryBusy(true);
		setEntryErr("");
		try {
			const res = await api<{ enabled?: boolean }>("/api/one-agent/config", { method: "PATCH", json: { enabled } });
			useStore.getState().set({ oneAgentEnabled: !!res?.enabled });
		} catch (e) {
			setEntryErr((e as Error).message || "切换对话入口失败，请稍后重试。");
		} finally {
			setEntryBusy(false);
		}
	};

	const entryMode = oneAgentEnabled ? "live" : "classic";

	return (
		<div className="space-y-5" data-testid="chat-settings" data-settings-key={CHAT_SETTINGS_KEY}>
			<section>
				<div className="mb-3 flex min-w-0 items-center gap-1.5 font-semibold">
					<span>对话入口模式</span>
					<Help>切换后会立即生效。切回经典多助理模式时，唯一主会话里已在途的私人事项和已交付成品都会保留，不会丢失，也不会影响原有群聊与渠道。</Help>
				</div>
				<div role="radiogroup" aria-label="对话入口模式" className="flex flex-wrap gap-2" data-testid="one-agent-mode-toggle">
					{ENTRY_MODE_OPTIONS.map((o) => {
						const checked = entryMode === o.value;
						return (
							<Button
								key={o.value}
								type="button"
								role="radio"
								aria-checked={checked}
								variant={checked ? "primary" : "outline"}
								disabled={entryBusy}
								onClick={() => void setEntryMode(o.value === "live")}
								data-testid={o.testId}
							>
								{o.label}
							</Button>
						);
					})}
				</div>
				<p className="mt-2 text-xs text-mut2">新版入口把所有日常交流收进同一条持续主对话，后台按事独立推进与交付；关闭时在途私人事项不会丢失，随时可无损切回。</p>
				{entryErr && <div className="mt-2"><ErrorBox text={entryErr} /></div>}
			</section>

			<section>
				<div className="mb-3 flex min-w-0 items-center gap-1.5 font-semibold">
					<span>发送快捷键</span>
					<Help>输入法选字（中文 / 日文）时的回车不会把消息发出去。这条偏好只保存在这台设备上。</Help>
				</div>
				<div role="radiogroup" aria-label="发送快捷键" className="flex flex-wrap gap-2" data-testid="send-shortcut">
					{SEND_SHORTCUT_OPTIONS.map((o) => (
						<Button key={o.value} type="button" role="radio" aria-checked={shortcut === o.value} variant={shortcut === o.value ? "primary" : "outline"} onClick={() => setSendShortcut(o.value)} data-testid={`send-shortcut-${o.value}`}>
							{o.label}
						</Button>
					))}
				</div>
				<p className="mt-2 text-xs text-mut2">单聊、群聊和帮手都用这个；发送按钮的提示会跟着变。</p>
			</section>

			<section>
				<div className="mb-3 flex min-w-0 items-center gap-1.5 font-semibold">
					<span>聊天网页链接打开方式</span>
					<Help>只保存在这台设备上；默认开启时，桌面端点击聊天里的普通 HTTP/HTTPS 链接会直接在右侧工作区打开。</Help>
				</div>
				<div role="radiogroup" aria-label="聊天网页链接打开方式" className="flex flex-wrap gap-2" data-testid="chat-link-open-mode">
					{LINK_OPEN_MODE_OPTIONS.map((o) => {
						const checked = linkMode === o.value;
						return (
							<Button
								key={o.value}
								type="button"
								role="radio"
								aria-checked={checked}
								variant={checked ? "primary" : "outline"}
								onClick={() => setOpenLinksInBuiltIn(o.value === "builtin")}
								data-testid={o.value === "builtin" ? "link-open-builtin" : "link-open-system"}
							>
								{o.label}
							</Button>
						);
					})}
				</div>
				<p className="mt-2 text-xs text-mut2">默认在桌面宽屏下于右侧打开 http/https 链接，按住 Cmd/Ctrl 或中键点击、mailto: 链接、窄屏端或无活跃对话时仍走系统浏览器。</p>
			</section>
		</div>
	);
}
