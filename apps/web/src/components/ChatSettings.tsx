import {
	LINK_OPEN_MODE_OPTIONS,
	setOpenLinksInBuiltIn,
	useOpenLinksInBuiltIn,
} from "../browser-links";
import { CHAT_SETTINGS_KEY, SEND_SHORTCUT_OPTIONS, setSendShortcut, useSendShortcut } from "../composer";
import { Button, Help } from "./ui";

/**
 * 设置 › 聊天与输入（导航 key = composer.ts 的 CHAT_SETTINGS_KEY = "chat"，深链 `?settings=chat`）。
 * 含「发送快捷键」与「聊天网页链接打开方式」，均为设备级 localStorage 偏好。
 */
export function ChatSettings() {
	const shortcut = useSendShortcut();
	const openInBuiltIn = useOpenLinksInBuiltIn();
	const linkMode = openInBuiltIn ? "builtin" : "system";
	return (
		<div className="space-y-5" data-testid="chat-settings" data-settings-key={CHAT_SETTINGS_KEY}>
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
