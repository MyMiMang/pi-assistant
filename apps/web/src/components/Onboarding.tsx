import { useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Provider } from "../types";
import { CustomChannelWizard } from "./ChannelAddWizard";
import { useCustomProviders } from "./CustomProvider";
import { DefaultModelPicker, ProviderList, ProviderSetup, useProviders } from "./Models";
import { Plus } from "lucide-react";
import { AgentEditor } from "./AgentEditor";
import { Button, cx, Help } from "./ui";
import { DesktopCost } from "./DesktopSettings";
import { BRAND } from "@pi-assistant/shared";

/** 首次运行向导：欢迎 → 选模型服务 → 登录 → 默认模型 → 创建第一个助理。已配置过模型（例如删光了助理）时直接进入最后一步。 */
export default function Onboarding() {
	const hasModel = useStore((s) => !!s.system?.modelSetupDone);
	const hasDefault = useStore((s) => !!s.system?.defaultModel);
	const [step, setStep] = useState(hasModel ? 4 : 0);
	const [provider, setProvider] = useState<Provider | null>(null);
	const { providers, reload } = useProviders();
	const custom = useCustomProviders();
	const [customMode, setCustomMode] = useState(false);
	const [customSavedName, setCustomSavedName] = useState<string | null>(null);
	const [modelSavedHint, setModelSavedHint] = useState(false);
	/** 「给助理安装电脑」：默认推荐开启，由用户选；点“开始设置”时才保存，退回取消则真正发送 enabled:false 撤回 */
	const [desk, setDesk] = useState(true);
	const [deskApplied, setDeskApplied] = useState<boolean | null>(null);
	const finish = async (agentId: string) => {
		await api("/api/settings", { method: "PUT", json: { onboarded: true } });
		const st = useStore.getState();
		await st.loadAgents();
		await st.selectAgent(agentId);
		await st.loadSystem();
	};
	/** Step 3 选默认模型保存：先写进度标志但停留在 Step 3，方便按需点「测试连接」后再点「下一步」。 */
	const onDefaultModelSaved = () => {
		setModelSavedHint(true);
		void api("/api/settings", { method: "PUT", json: { onboarded: true } }).catch(() => {});
	};
	const toCreate = () => void api("/api/settings", { method: "PUT", json: { onboarded: true } }).then(() => setStep(4));
	const startSetup = () => {
		if (desk && deskApplied !== true) {
			void api("/api/desktop", { method: "PUT", json: { enabled: true } }).catch(() => {});
			setDeskApplied(true);
		} else if (!desk && deskApplied === true) {
			void api("/api/desktop", { method: "PUT", json: { enabled: false } }).catch(() => {});
			setDeskApplied(false);
		}
		setStep(1);
	};
	const current = provider ? (providers.find((p) => p.id === provider.id) ?? provider) : null;
	const steps = ["欢迎", "选择模型服务", "登录", "默认模型", "创建助理"];
	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-bg/90 p-0 backdrop-blur sm:p-6 ">
			<div className="flex h-full w-full max-w-2xl flex-col overflow-hidden bg-white shadow-2xl sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl dark:bg-zinc-900">
				<div className="flex gap-1.5 px-6 pt-6">
					{steps.map((s, i) => (
						<div key={s} className={cx("h-1 flex-1 rounded-full", i <= step ? "bg-accent" : "bg-zinc-200 dark:bg-zinc-800")} />
					))}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto p-6">
					{step === 0 && (
						<div className="space-y-4 py-6 text-center">
							<img src="/icon-512.png" className="mx-auto h-20 w-20 rounded-3xl shadow-lg" alt="" />
							<h1 className="text-2xl font-bold">欢迎使用 {BRAND.name}</h1>
							<p className="mx-auto max-w-md text-sm leading-relaxed text-zinc-500">
								{BRAND.tagline}手机扫码就能随时随地使用。
								<br />
								开始前，需要连接一个 AI 模型服务。你的凭据只加密保存在这台电脑上。
							</p>
							<label className="mx-auto flex max-w-md items-start gap-3 rounded-xl border border-zinc-200 p-3 text-left dark:border-zinc-800">
								<input type="checkbox" className="mt-1 accent-[var(--acc)]" checked={desk} onChange={(e) => setDesk(e.target.checked)} data-testid="onboarding-desktop" />
								<span className="space-y-1">
									<span className="block text-sm font-medium">给助理安装电脑（推荐）</span>
									<span className="block text-xs text-zinc-500">后台下载，之后可在设置里开关。 <Help>助理会有一台自己的桌面电脑（浏览器、微信等应用），在后台下载，之后也可以在 设置 › 助理电脑 里开关。</Help></span>
									<DesktopCost />
								</span>
							</label>
						</div>
					)}
					{step === 1 && (
						<div className="space-y-3">
							<h2 className="text-lg font-semibold">选择模型服务</h2>
							<p className="text-sm text-zinc-500">支持 API Key，也支持用已有的订阅账号登录（如 ChatGPT、Claude、GitHub Copilot 等）。</p>
							<Button variant="outline" onClick={() => (setProvider(null), setCustomSavedName(null), setCustomMode(true), setStep(2))}>
								<Plus size={15} /> 自定义服务（中转站 / 第三方 / 本地模型）
							</Button>
							<ProviderList providers={providers} selected={provider?.id} onPick={(p) => (setProvider(p), setCustomSavedName(null), setCustomMode(!!p.custom), setStep(2))} />
						</div>
					)}
					{step === 2 && customMode && (
						<div className="space-y-3">
							<h2 className="text-lg font-semibold">添加自定义模型服务</h2>
							<p className="text-sm text-zinc-500">中转站、第三方或本地模型。 <Help>填写接口地址和 Key，模型列表可以自动获取或批量粘贴。</Help></p>
							{customSavedName && current?.configured ? (
								<div className="space-y-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4 text-sm" data-testid="onboarding-custom-saved">
									<div className="font-medium text-emerald-700 dark:text-emerald-300">已保存自定义服务「{current.name}」</div>
									<p className="text-xs text-mut">你可以直接点右下角「下一步」选择默认模型，或重新添加一条渠道。</p>
									<Button size="sm" variant="outline" onClick={() => setCustomSavedName(null)}>重新添加自定义服务</Button>
								</div>
							) : (
								<CustomChannelWizard
									apis={custom.apis}
									onSaved={(m) => {
										setProvider({ id: m.id, name: m.name, configured: true, custom: true, modelCount: m.models?.length ?? 0 });
										setCustomSavedName(m.name);
										void reload();
										void custom.reload();
										setStep(3);
									}}
								/>
							)}
						</div>
					)}
					{step === 2 && !customMode && current && (
						<div className="space-y-3">
							<h2 className="text-lg font-semibold">登录 {current.id === "mock" ? "Mock 模型" : current.name}</h2>
							<ProviderSetup provider={current} onConfigured={() => void reload()} />
						</div>
					)}
					{step === 3 && (
						<div className="space-y-3">
							<h2 className="text-lg font-semibold">选择默认模型</h2>
							<p className="text-sm text-zinc-500">之后可以在「设置 → 模型」里随时更换，也可以给每个助理单独指定模型。</p>
							<DefaultModelPicker providerId={current?.id} onSaved={onDefaultModelSaved} />
							{modelSavedHint && (
								<p className="text-xs text-emerald-600 dark:text-emerald-400" role="status" data-testid="onboarding-model-saved">
									已保存默认模型，可点「测试连接」验证，或点「下一步」继续创建助理。
								</p>
							)}
						</div>
					)}
					{step === 4 && (
						<div className="space-y-4">
							<div>
								<h2 className="text-lg font-semibold">创建你的第一个助理</h2>
								<p className="text-sm text-zinc-500">给它起个名字、挑个头像。 <Help>之后可以随时再创建更多助理，每个都有自己的人设、模型、记忆和电脑。</Help></p>
							</div>
							<AgentEditor showModel={false} submitLabel="创建并开始" onDone={(a) => void finish(a.id)} />
						</div>
					)}
				</div>
				<div className={cx("flex items-center justify-between border-t border-zinc-200 px-6 py-4 dark:border-zinc-800", step === 4 && "hidden")}>
					{step > 0 ? (
						<Button variant="ghost" onClick={() => setStep(step - 1)}>
							上一步
						</Button>
					) : (
						<span />
					)}
					{step === 0 && (
						<Button variant="primary" onClick={startSetup}>
							开始设置
						</Button>
					)}
					{step === 2 && (
						<Button variant="primary" disabled={!current || (!current.configured && current.id !== "mock")} onClick={() => setStep(3)}>
							下一步
						</Button>
					)}
					{step === 3 && (
						<Button variant="primary" disabled={!hasDefault} onClick={toCreate}>
							下一步
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}
