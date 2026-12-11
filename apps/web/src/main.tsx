import "./migrate"; // 必须最先执行：注册自定义主题并迁移 localStorage
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import "./themes/macos-titlebar.css";
import "./themes/remote-peer.css";
import { installExternalLinkHandling } from "./externalLinks";
import { installDesktopChrome } from "./desktopChrome";
import { installMacWindowChrome } from "./macosWindow";
import { applyTheme, readStoredAppearance } from "./theme-apply";
import { installViewportHeight } from "./viewport";

const App = lazy(() => import("./App"));
const HostFloatBar = lazy(() => import("./components/HostFloatBar"));
const PairPage = lazy(() => import("./components/PairPage"));
const PetWindow = lazy(() => import("./pet/PetWindow"));

// macOS 桌面窗口：透明覆盖式标题栏的顶部留白 + 拖动区（其他环境是空操作）
installMacWindowChrome();

// 手机浏览器：App shell 跟着可视 viewport 走（键盘 / 地址栏 / 横竖屏），只有聊天内容滚动
installViewportHeight();

// 桌面程序里外链交给系统默认浏览器（聊天/群聊/子代理/工具结果共用；普通浏览器是空操作）。
// 桌宠窗口不装：它的 capability 没放行 opener，且 on_new_window 会把新窗口请求转成「在主窗口打开本机路径」。
if (location.pathname !== "/pet") installExternalLinkHandling();

const { theme, accent, skin } = readStoredAppearance();
applyTheme(theme, accent, skin);
// Windows / Linux 桌面：滚动条统一成细样式、窗口标题栏跟 App 明暗走（Mac 不受影响）
if (location.pathname !== "/pet") installDesktopChrome();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
	const s = readStoredAppearance();
	applyTheme(s.theme, s.accent, s.skin);
});
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "127.0.0.1" || location.hostname === "localhost"))
	navigator.serviceWorker.register("/sw.js").catch(() => {});

const page = location.pathname === "/pair" ? <PairPage /> : location.pathname === "/hostbar" ? <HostFloatBar /> : location.pathname === "/pet" ? <PetWindow /> : <App />;
createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<Suspense fallback={null}>{page}</Suspense>
	</StrictMode>,
);
