import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { buildFrontendTestBundle, findChromeExecutable } from "./browser-test-harness.ts";

const HARNESS = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ThinkingSlider } from "./components/ThinkingSlider";
import { ModelMenu, ModelPoolMenu, type ModelEntry } from "./components/ModelPicker";
import { useAttachUploader } from "./components/Attachments";
import { invalidateTargetRequests } from "./api";

const EXT_LEVELS = ["off", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const STD_LEVELS = ["off", "low", "medium", "high"];
const MODELS: ModelEntry[] = [
	{ provider: "codex", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", reasoning: true, thinking: EXT_LEVELS, upgrade: { model: "gpt-6.3-astra", copy: "有新模型可用", retirementAt: 1900000000 } },
	{ provider: "codex", id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: true, thinking: STD_LEVELS, upgrade: { model: "gpt-6.1-sol" } },
];
const PROVIDERS = [{ id: "codex", name: "Codex CLI", configured: true, custom: false, modelCount: 2 }];

const picks: string[] = [];
let uploadGate: (() => void) | null = null;
const uploadStarted: string[] = [];

function Harness() {
	const [mode, setMode] = useState<"ext" | "std">("ext");
	const [level, setLevel] = useState<string>("medium");
	const levels = mode === "ext" ? EXT_LEVELS : STD_LEVELS;
	const up = useAttachUploader(async (file) => {
		uploadStarted.push(file.name);
		await new Promise<void>((r) => { uploadGate = r; });
		return { fileId: "f-" + file.name, name: file.name, mime: file.type || "text/plain", size: file.size };
	}, "agent:a1");

	(window as any).__api = {
		picks,
		setMode,
		setLevel,
		getLevel: () => level,
		clearPicks: () => { picks.length = 0; },
		startEpochUpload: () => {
			uploadStarted.length = 0;
			const f1 = new File(["aaa"], "first.txt", { type: "text/plain" });
			const f2 = new File(["bbb"], "second.txt", { type: "text/plain" });
			void up.addFiles([f1, f2]);
		},
		switchEpochAndResolve: () => {
			invalidateTargetRequests();
			uploadGate?.();
			uploadGate = null;
		},
		uploadState: () => ({ uploading: up.uploading, pending: up.pending.length, started: [...uploadStarted] }),
	};

	return (
		<div style={{ padding: 12, maxWidth: "100%" }}>
			<div className="pa-pop pa-compact-pop rounded-xl border border-line bg-card shadow-lg" style={{ position: "relative" }} data-testid="slider-box">
				<ThinkingSlider
					testid="thinking"
					levels={levels}
					current={level}
					modelName="GPT-6.1 Sol"
					onPick={(next) => {
						if (next) {
							picks.push(next);
							setLevel(next);
						}
					}}
				/>
			</div>
			<div style={{ marginTop: 12 }}>
				<ModelMenu id="m" models={MODELS} providers={PROVIDERS as any} value={{ provider: "codex", id: "gpt-6.1-sol" }} onPick={() => {}} inline />
			</div>
			<div style={{ marginTop: 12 }}>
				<ModelPoolMenu id="pool" models={MODELS} providers={PROVIDERS as any} value={[]} onToggle={() => {}} />
			</div>
		</div>
	);
}

createRoot(document.getElementById("app")!).render(<Harness />);
`;

test("无头 Chromium：思考滑块点击/同档不提交/capture 抛错降级/拖出轨道松手/扩展档提示/epoch 上传归零", async (t) => {
	const { chromium } = await import("playwright-core");
	const executablePath = findChromeExecutable(chromium.executablePath());
	if (!executablePath) return void t.skip("未检测到本地 Chrome 可执行文件");

	const { jsCode, cssCode } = await buildFrontendTestBundle(HARNESS, [
		"components/ThinkingSlider.tsx",
		"components/ModelPicker.tsx",
		"components/ModelPoolPicker.tsx",
		"components/Attachments.tsx",
		"components/ui.tsx",
	]);

	const html = `<!doctype html><html lang="zh-CN" data-skin="noir" data-mode="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${cssCode}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`;
	const server = createServer((req, res) => {
		if (req.url === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
			res.end(jsCode);
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(html);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as { port: number }).port;
	const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
	const pageErrors: string[] = [];

	try {
		const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, locale: "zh-CN" });
		page.on("pageerror", (e) => pageErrors.push(String(e)));
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.getByTestId("thinking-body").waitFor();

		// 1. touch-action: none 已作用在 .pa-think-step
		const touchAction = await page.locator('[data-testid="thinking-high"]').evaluate((el) => getComputedStyle(el).touchAction);
		assert.equal(touchAction, "none", ".pa-think-step 应设置 touch-action: none");

		// 2. 正常点击各刻度按钮：只触发一次提交，点同一档不提交
		await page.getByTestId("thinking-ultra").click();
		await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["ultra"]);
		assert.equal(await page.getByTestId("thinking-persistent-note").count(), 0);

		await page.getByTestId("thinking-ultra").click();
		await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["ultra"], "点同一档不提交");

		await page.getByTestId("thinking-persistent").click();
		await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["ultra", "persistent"]);
		const noteText = await page.getByTestId("thinking-persistent-note").innerText();
		assert.match(noteText, /持续工作模式耗时久且消耗较多额度/);

		// 1920px 与 390px 下 persistent 提示均零横向溢出
		const ov1920 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert.ok(ov1920 <= 1, `1920px 不应横向溢出：${ov1920}`);
		await page.setViewportSize({ width: 390, height: 844 });
		const ov390 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert.ok(ov390 <= 1, `390px 不应横向溢出：${ov390}`);
		await page.setViewportSize({ width: 1920, height: 1080 });

		// 3. 帮助气泡文案：含原生扩展档 vs 标准 7 档子集
		await page.locator('[data-testid="thinking-body"] [data-testid="help"]').hover();
		assert.match(await page.getByTestId("help-pop").innerText(), /含原生扩展档位/);
		await page.mouse.move(0, 0);
		await page.keyboard.press("Escape");
		await page.evaluate(() => (window as any).__api.setMode("std"));
		await page.waitForTimeout(40);
		await page.locator('[data-testid="thinking-body"] [data-testid="help"]').hover();
		assert.match(await page.getByTestId("help-pop").innerText(), /Pi 的 7 档里的子集/);
		await page.mouse.move(0, 0);
		await page.keyboard.press("Escape");
		await page.evaluate(() => (window as any).__api.setMode("ext"));
		await page.getByTestId("thinking-persistent").waitFor();

		// 4. 模拟 WKWebView/Safari setPointerCapture 抛 NotFoundError
		await page.evaluate(() => {
			(window as any).__api.clearPicks();
			HTMLElement.prototype.setPointerCapture = function () {
				throw new DOMException("No active pointer with the given id is found", "NotFoundError");
			};
			HTMLElement.prototype.releasePointerCapture = function () {
				throw new DOMException("No active pointer with the given id is found", "NotFoundError");
			};
		});

		// 4a. capture 抛错后点击刻度按钮仍正常提交且仅提交一次
		await page.getByTestId("thinking-low").click();
		await page.waitForTimeout(120);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["low"], "capture 抛错时点击刻度应提交一次");

		// 4b. capture 抛错后在轨道按下、拖出轨道上下边界外松手，仍正常预览并提交目标档位
		const box = await page.locator(".pa-think-track-inner").boundingBox();
		assert.ok(box);
		await page.mouse.move(box.x + box.width * 0.15, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * 0.99, box.y + box.height + 120, { steps: 5 });
		assert.equal(await page.getByTestId("thinking-current").innerText(), "持续工作", "拖出轨道外预览应更新到持续工作");
		assert.equal(await page.getByTestId("thinking-persistent-note").count(), 1, "预览到 persistent 时应显示提醒");
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["low"], "松手前不应提交");
		await page.mouse.up();
		await page.waitForTimeout(120);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["low", "persistent"], "拖出轨道外松手应提交目标档位");

		// 4c. 纯 click 兜底（绕过 pointerdown/pointerup 直接触发按钮 click）也能正常提交
		await page.evaluate(() => (document.querySelector('[data-testid="thinking-high"]') as HTMLButtonElement).click());
		await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["low", "persistent", "high"]);

		// 4d. 在刻度按钮内按下后窗口 blur 取消，200ms 后松手产生的合成 click 不得误提交
		const stepBox = await page.getByTestId("thinking-off").boundingBox();
		assert.ok(stepBox);
		await page.mouse.move(stepBox.x + stepBox.width / 2, stepBox.y + stepBox.height / 2);
		await page.mouse.down();
		await page.evaluate(() => window.dispatchEvent(new Event("blur")));
		await page.waitForTimeout(200);
		await page.mouse.up();
		await page.waitForTimeout(100);
		assert.deepEqual(await page.evaluate(() => (window as any).__api.picks), ["low", "persistent", "high"], "blur 取消后松手合成 click 不应提交");

		// 5. 模型升级提示在 ModelMenu 与 ModelPoolMenu 均柔和展示
		const menuHints = await page.getByTestId("m-upgrade-hint").allInnerTexts();
		assert.equal(menuHints.length, 2);
		assert.match(menuHints[0], /有新模型可用.*gpt-6\.3-astra.*2030-03-18/);
		assert.match(menuHints[1], /建议升级至 gpt-6\.1-sol/);
		assert.equal(await page.getByTestId("pool-upgrade-hint").count(), 2);

		// 6. useAttachUploader 队列中途 epoch 变化时，uploading 必定归零且不遗留僵尸 pending
		await page.evaluate(() => (window as any).__api.startEpochUpload());
		await page.waitForTimeout(40);
		const mid = await page.evaluate(() => (window as any).__api.uploadState());
		assert.equal(mid.uploading, 2);
		await page.evaluate(() => (window as any).__api.switchEpochAndResolve());
		await page.waitForTimeout(60);
		const after = await page.evaluate(() => (window as any).__api.uploadState());
		assert.equal(after.uploading, 0, "epoch 变化跳过剩余文件时 uploading 必须归零");
		assert.equal(after.pending, 0, "epoch 变化跳过后不遗留僵尸 pending");
		assert.deepEqual(after.started, ["first.txt"], "epoch 变化后不再开始第二份文件上传");

		assert.deepEqual(pageErrors, [], `不应有页面异常：${pageErrors.join(" | ")}`);
	} finally {
		await browser.close();
		server.close();
	}
});
