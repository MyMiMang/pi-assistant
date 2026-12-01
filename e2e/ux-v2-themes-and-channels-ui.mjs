/** UX v2: built UI → real temporary HTTP/WS → Mock + loopback /models only.
 * Build once, then run serially: node e2e/ux-v2-themes-and-channels-ui.mjs
 * No route mocks, production data, real credentials, or inference upstream.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { browserEnv } from "./fixtures/temp-server.mjs";
import { withChannelModelAdd, extraModel } from "./fixtures/channel-model-add.mjs";
import { stableShot, waitStable } from "./fixtures/stable-shot.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const shots = join(root, "artifacts/ux-v2-review");
assert.ok(existsSync(join(root, "apps/web/dist/index.html")), "先构建 @pi-assistant/web");
mkdirSync(shots, { recursive: true });

await withChannelModelAdd(async ({ base, run, a, json, request, snapshot, hits }) => {
	await json("/api/agents", "POST", { name: "UX v2 临时 Mock 助理" });
	const browser = await chromium.launch({
		executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		headless: true, env: browserEnv(run),
	});
	try {
		const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", colorScheme: "light", serviceWorkers: "block", acceptDownloads: true });
		page.setDefaultTimeout(15000);
		const errors = [], dialogs = [], wsEvents = [], writes = [];
		page.on("pageerror", (e) => errors.push(e.message));
		page.on("dialog", (d) => { dialogs.push(d.type()); void d.dismiss(); });
		page.on("websocket", (ws) => ws.on("framereceived", ({ payload }) => {
			try { wsEvents.push(JSON.parse(String(payload))); } catch { /* non-JSON heartbeat */ }
		}));
		page.on("request", (r) => {
			const path = new URL(r.url()).pathname;
			if (r.method() !== "GET" && /^\/api\/(themes|models\/custom)/.test(path)) writes.push({ path, method: r.method(), body: r.postDataJSON() });
		});
		const id = (s) => page.getByTestId(s);
		const appearance = async () => {
			await page.goto(`${base}/?settings=appearance`);
			await id("open-theme-designer").waitFor();
		};
		const models = async () => {
			await page.goto(`${base}/?settings=models`);
			await id("model-services").waitFor();
			await id(`service-toggle-${a.id}`).waitFor();
		};
		const state = () => page.evaluate(() => ({
			skin: document.documentElement.dataset.skin,
			mode: document.documentElement.dataset.mode,
			bg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim().toLowerCase().replace(/^#([a-f0-9])([a-f0-9])([a-f0-9])$/, (_, r, g, b) => `#${r}${r}${g}${g}${b}${b}`),
		}));
		const stored = () => page.evaluate(() => Object.fromEntries(["pia.skin", "pia.theme", "pia.accent", "pia.customThemes"].map((k) => [k, localStorage.getItem(k)])));
		const waitState = async (skin, mode) => page.waitForFunction(({ skin, mode }) => document.documentElement.dataset.skin === skin && (!mode || document.documentElement.dataset.mode === mode), { skin, mode });
		const shot = (name, locator) => stableShot(page, locator, join(shots, name));
		const noOverflow = async (label, locator) => {
			await waitStable(page, locator);
			const metrics = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth }));
			assert.ok(metrics.scroll <= metrics.width + 1, `${label}: ${JSON.stringify(metrics)}`);
		};
		const responseFor = async (path, method, click) => {
			const [res] = await Promise.all([
				page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === method), click(),
			]);
			assert.ok(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`);
			return res.json();
		};
		const savedTheme = async (themeId) => {
			const library = await json("/api/themes");
			const manifest = library.themes.find((t) => t.id === themeId);
			assert.ok(manifest, `GET /api/themes 缺少 ${themeId}`);
			const rel = relative(run.data, library.themesDir);
			assert.ok(rel && !rel.startsWith("..") && !rel.startsWith("/"), "只读取临时数据内主题文件");
			const disk = JSON.parse(readFileSync(join(library.themesDir, `${themeId}.json`), "utf8"));
			assert.deepEqual(disk, manifest, "GET 与落盘内容一致");
			return manifest;
		};
		const openJson = async () => {
			await id("open-theme-designer").click();
			await id("theme-studio-tab-json").click();
		};
		const setDraft = (m) => id("theme-json-editor").fill(JSON.stringify(m, null, 2));
		const importDraft = (m) => id("theme-import-input").setInputFiles({ name: "theme-fixture.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(m)) });
		const saveStudio = async (manifest, method) => {
			await responseFor(method === "PUT" ? `/api/themes/${manifest.id}` : "/api/themes", method, () => id("theme-apply").click());
			await id("theme-designer").waitFor({ state: "hidden" });
			await id(`edit-${manifest.id}`).waitFor();
			await waitState(`custom-${manifest.id}`);
			assert.equal((await stored())["pia.skin"], `custom-${manifest.id}`);
			const saved = await savedTheme(manifest.id);
			assert.equal(saved.name, manifest.name);
			assert.deepEqual(saved.modes, manifest.modes);
		};

		// a. Exactly one builtin card, pure white/black, persistent mode.
		await appearance();
		assert.deepEqual(await page.locator("[data-theme-id]").evaluateAll((els) => els.map((e) => e.dataset.themeId)), ["default"]);
		for (const old of ["glass", "warm", "noir", "pixel", "claude-warm"]) assert.equal(await page.locator(`[data-theme-id="${old}"]`).count(), 0);
		await page.locator('[data-theme-id="default"]').click();
		for (const [mode, color, filename] of [["light", "#ffffff", "01-appearance-light.png"], ["dark", "#000000", "02-appearance-dark.png"]]) {
			await id(`appearance-mode-${mode}`).click();
			await waitState("default", mode);
			assert.equal((await state()).bg, color);
			await page.reload();
			await id("open-theme-designer").waitFor();
			await waitState("default", mode);
			assert.equal((await state()).bg, color);
			assert.deepEqual(await page.locator("[data-theme-id]").evaluateAll((els) => els.map((e) => e.dataset.themeId)), ["default"]);
			await shot(filename, id("open-theme-designer"));
		}
		await id("appearance-mode-light").click();
		const baseline = await state(), baselineStored = await stored();

		// b. Studio local preview transaction + genuine POST/PUT, export/import and fail closed.
		await openJson();
		const draft = JSON.parse(await id("theme-json-editor").inputValue());
		draft.name = "UX 蓝白主题";
		draft.modes.light["--bg"] = "#eef6ff";
		draft.modes.dark["--bg"] = "#101827";
		await setDraft(draft);
		await id("theme-full-preview").click();
		await id("theme-preview-banner").waitFor();
		await waitState(`custom-${draft.id}`, "light");
		assert.equal((await state()).bg, "#eef6ff");
		assert.deepEqual(await stored(), baselineStored, "Studio 预览不能写已保存外观");
		await shot("03-theme-studio-preview.png", id("theme-designer"));
		await id("theme-cancel").click();
		await id("theme-preview-banner").waitFor({ state: "hidden" });
		assert.deepEqual(await state(), baseline);
		assert.deepEqual(await stored(), baselineStored);
		assert.equal((await json("/api/themes")).themes.length, 0);

		await openJson();
		await setDraft(draft);
		await saveStudio(draft, "POST");
		await page.reload();
		await id(`edit-${draft.id}`).click();
		await id("theme-studio-tab-json").click();
		const edited = JSON.parse(await id("theme-json-editor").inputValue());
		edited.name = "UX 蓝白修订";
		edited.modes.light["--acc"] = "#2255cc";
		await setDraft(edited);
		await saveStudio(edited, "PUT");
		assert.equal((await json("/api/themes")).themes.length, 1, "PUT 不应新增主题");
		await page.reload();
		await id(`edit-${draft.id}`).click();
		await id("theme-studio-tab-json").click();
		assert.equal(JSON.parse(await id("theme-json-editor").inputValue()).name, edited.name);
		const [download] = await Promise.all([page.waitForEvent("download"), id("theme-export").click()]);
		const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
		assert.equal(exported.id, edited.id);
		assert.deepEqual(exported.modes, edited.modes);
		await id("theme-cancel").click();
		await openJson();
		const imported = { ...exported, id: "ux-v2-imported", name: "UX 导入副本" };
		await importDraft(imported);
		await page.waitForFunction(() => JSON.parse(document.querySelector('[data-testid="theme-json-editor"]').value).id === "ux-v2-imported");
		assert.equal(await id("theme-errors").count(), 0);
		await saveStudio(imported, "POST");
		await page.reload();
		await id(`edit-${imported.id}`).waitFor();
		await openJson();
		const bad = structuredClone(imported);
		bad.id = "ux-v2-dangerous";
		bad.modes.light["--bg"] = 'url("https://invalid.example/tracker")';
		const beforeBad = await stored(), beforeBadState = await state();
		const beforeLibrary = (await json("/api/themes")).themes;
		await importDraft(bad);
		await id("theme-errors").waitFor();
		assert.equal(await id("theme-apply").isDisabled(), true, "危险 CSS 必须禁用保存");
		assert.deepEqual(await stored(), beforeBad);
		assert.deepEqual(await state(), beforeBadState);
		const rejected = await request("/api/themes", "POST", { manifest: bad });
		assert.equal(rejected.status, 400, "服务端也必须拒绝危险 CSS");
		assert.deepEqual((await json("/api/themes")).themes, beforeLibrary);
		await id("theme-cancel").click();

		// c. External HTTP POST causes real browser WS event/banner, never direct store calls.
		await page.locator('[data-theme-id="default"]').click();
		await id("appearance-mode-light").click();
		const wsBaseline = await state(), wsStored = await stored();
		const pushed = { ...exported, id: "ux-v2-ws-preview", name: "UX 助理实时预览" };
		const push = async () => {
			await json("/api/themes/preview", "POST", { manifest: pushed, source: "agent" });
			await id("theme-preview-banner").waitFor();
			await waitState(`custom-${pushed.id}`);
			assert.ok(wsEvents.some((e) => e.type === "themes.preview" && e.manifest?.id === pushed.id), "必须捕获真实 WS themes.preview");
		};
		await push();
		assert.match(await id("theme-preview-banner").innerText(), /来自助理/);
		await id("theme-preview-toggle-mode").click();
		await waitState(`custom-${pushed.id}`, "dark");
		assert.equal((await state()).bg, pushed.modes.dark["--bg"]);
		await id("theme-preview-toggle-mode").click();
		await waitState(`custom-${pushed.id}`, "light");
		assert.deepEqual(await stored(), wsStored);
		await shot("04-ws-preview-banner.png", id("theme-preview-banner"));
		await responseFor("/api/themes/preview", "POST", () => id("theme-preview-cancel").click());
		await id("theme-preview-banner").waitFor({ state: "hidden" });
		assert.deepEqual(await state(), wsBaseline);
		assert.deepEqual(await stored(), wsStored);
		assert.equal((await json("/api/themes")).themes.some((m) => m.id === pushed.id), false);
		await push();
		await responseFor("/api/themes", "POST", () => id("theme-preview-save").click());
		await id("theme-preview-banner").waitFor({ state: "hidden" });
		await savedTheme(pushed.id);
		assert.equal((await stored())["pia.skin"], `custom-${pushed.id}`);
		await page.reload();
		await id(`edit-${pushed.id}`).waitFor();
		await waitState(`custom-${pushed.id}`);
		await page.locator('[data-theme-id="default"]').click();
		await page.locator(`[data-theme-id="custom-${pushed.id}"]`).click();
		await waitState(`custom-${pushed.id}`);
		await page.locator('[data-theme-id="default"]').click();

		// d. Master-detail, preset templates, actual two-step catalog fetch and save.
		await models();
		await id(`service-toggle-${a.id}`).click();
		await id("relay-detail").waitFor();
		const sidebar = await id("channel-sidebar").boundingBox(), detail = await id("channel-detail-pane").boundingBox();
		assert.ok(sidebar && detail && sidebar.x + sidebar.width <= detail.x + 1, "桌面必须左右 Master-Detail");
		await shot("05-models-master-detail-light.png", id("model-services-panel"));
		await appearance();
		await id("appearance-mode-dark").click();
		await models();
		await id(`service-toggle-${a.id}`).click();
		await shot("06-models-master-detail-dark.png", id("model-services-panel"));
		await id("add-service-open").click();
		await id("channel-presets-grid").waitFor();
		const presets = page.locator('[data-testid^="channel-preset-"]');
		assert.ok(await presets.count() >= 3, "须展示常用预设");
		await presets.first().click();
		await id("custom-wizard-step1").waitFor();
		assert.ok((await id("wizard-name").inputValue()).trim());
		assert.match(await id("wizard-url").inputValue(), /^https?:\/\//);
		// Inspect preset only; never submit or connect to its public endpoint.
		await id("custom-wizard-step1").getByRole("button", { name: "返回", exact: true }).click();
		await id("add-custom-relay").click();
		await id("wizard-name").fill("UX 本地 Mock 渠道");
		await id("wizard-url").fill(a.baseUrl);
		await id("wizard-nokey").check();
		await shot("07-channel-add-wizard.png", id("add-service"));
		const hitsBefore = hits.length;
		await responseFor("/api/models/custom/fetch-models", "POST", () => id("wizard-next").click());
		await id("custom-wizard-step2").waitFor();
		assert.ok(hits.length > hitsBefore, "下一步必须访问本地 /models 上游");
		await id("wizard-model-list").getByText(extraModel, { exact: true }).waitFor();
		const channel = await responseFor("/api/models/custom", "POST", () => id("wizard-finish").click());
		assert.ok(channel.id);
		await id("add-service").waitFor({ state: "hidden" });
		await id(`service-toggle-${channel.id}`).click();
		await id("relay-detail").getByRole("heading", { name: "UX 本地 Mock 渠道" }).waitFor();
		assert.equal(await id("relay-detail").getByRole("tab").count(), 2);
		await id("channel-tab-connection").click();
		assert.equal(await id("channel-tab-connection").getAttribute("aria-selected"), "true");
		await id("channel-tab-models").click();

		// e. Unknown model (catalog contains no input) defaults off; edits must PATCH.
		const vision = id(`model-vision-${extraModel}`);
		assert.equal(await vision.getAttribute("aria-pressed"), "false");
		const patchPath = `/api/models/custom/${channel.id}/models`;
		await responseFor(patchPath, "PATCH", () => vision.click());
		await page.waitForFunction((model) => document.querySelector(`[data-testid="model-vision-${model}"]`)?.getAttribute("aria-pressed") === "true", extraModel);
		await id(`model-thinking-${extraModel}`).click();
		await id("thinking-toggle").check();
		for (const lv of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) await id(`thinking-level-${lv}`).waitFor();
		for (const lv of ["off", "high"]) if (await id(`thinking-level-${lv}`).getAttribute("aria-pressed") !== "true") await id(`thinking-level-${lv}`).click();
		await responseFor(patchPath, "PATCH", () => id("thinking-save").click());
		await id("thinking-inline-panel").waitFor({ state: "hidden" });
		const persistedModel = (await snapshot(channel.id)).models.find((m) => m.id === extraModel);
		assert.equal(persistedModel.visionOverride, true);
		assert.equal(persistedModel.reasoning, true);
		assert.ok(Object.hasOwn(persistedModel.thinkingLevelMap, "off"));
		assert.ok(Object.hasOwn(persistedModel.thinkingLevelMap, "high"));
		await page.reload();
		await id(`service-toggle-${channel.id}`).click();
		assert.equal(await vision.getAttribute("aria-pressed"), "true");
		await id(`model-thinking-${extraModel}`).click();
		assert.equal(await id("thinking-toggle").isChecked(), true);
		assert.equal(await id("thinking-level-off").getAttribute("aria-pressed"), "true");
		assert.equal(await id("thinking-level-high").getAttribute("aria-pressed"), "true");
		await id("thinking-inline-panel").getByRole("button", { name: "取消", exact: true }).click();
		assert.deepEqual((await snapshot(channel.id)).models.find((m) => m.id === extraModel), persistedModel);
		assert.equal(writes.filter((r) => r.path === patchPath && r.method === "PATCH").length, 2);

		// f. 390 × 844: appearance, Studio, list, detail, connection, back.
		await page.setViewportSize({ width: 390, height: 844 });
		await appearance();
		await id("appearance-mode-light").click();
		await noOverflow("390 外观", id("open-theme-designer"));
		await id("open-theme-designer").click();
		await noOverflow("390 可视化工作台", id("theme-designer"));
		await id("theme-studio-tab-json").click();
		await noOverflow("390 JSON 工作台", id("theme-designer"));
		await id("theme-cancel").click();
		await models();
		await noOverflow("390 模型列表", id("channel-sidebar"));
		await id(`service-toggle-${channel.id}`).click();
		await noOverflow("390 模型详情", id("channel-detail-pane"));
		assert.equal(await id("channel-sidebar").isVisible(), false);
		await shot("08-models-mobile-390.png", id("channel-detail-pane"));
		await id("channel-tab-connection").click();
		await noOverflow("390 连接详情", id("channel-detail-pane"));
		await id("channel-mobile-back").click();
		await noOverflow("390 返回列表", id("channel-sidebar"));
		assert.equal(await id("channel-detail-pane").isVisible(), false);
		await id(`service-toggle-${channel.id}`).click();
		await id("relay-delete").click();
		await id("confirm-dialog").waitFor();
		await id("confirm-cancel").click();
		assert.ok(await snapshot(channel.id), "取消删除保留渠道");
		await id("relay-delete").click();
		await id("confirm-dialog").waitFor();
		await responseFor(`/api/models/custom/${channel.id}`, "DELETE", () => id("confirm-ok").click());
		await id(`service-toggle-${channel.id}`).waitFor({ state: "detached" });
		assert.equal(await snapshot(channel.id), undefined);
		await page.reload();
		await id("model-services").waitFor();
		assert.equal(await id(`service-toggle-${channel.id}`).count(), 0);
		assert.deepEqual(dialogs, [], "删除必须使用应用确认框，无原生 dialog");
		assert.deepEqual(errors, [], "不能忽略真实前端异常");
		console.log("PASS UX v2 a–g: theme HTTP/WS persistence, safe import, channel wizard/PATCH/delete, 390 overflow; eight screenshots in artifacts/ux-v2-review");
	} finally {
		await browser.close();
	}
});
