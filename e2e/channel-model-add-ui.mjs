/** Built web UI → real temp service → synthetic loopback catalog. No inference. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { browserEnv } from "./fixtures/temp-server.mjs";
import { withChannelModelAdd, existingModel, sharedModel, extraModel, skippedModel } from "./fixtures/channel-model-add.mjs";

assert.ok(existsSync(new URL("../apps/web/dist/index.html", import.meta.url)), "build @pi-assistant/web first");
await withChannelModelAdd(async ({ base, run, a, b, custom, snapshot, picker, hits, failure, json, catalogs }) => {
	const agent = await json("/api/agents", "POST", { name: "保留模型选择", model: { provider: b.id, id: sharedModel }, thinking: "off" });
	const bBefore = [await snapshot(b.id), await picker(b.id)];
	const aBefore = await snapshot(a.id);
	const selection = async () => [(await json("/api/agents")).find((x) => x.id === agent.id).model, await json("/api/models/defaults")];
	const selectionBefore = await selection();
	assert.equal(selectionBefore[0]?.provider, b.id);
	assert.equal(selectionBefore[0]?.id, sharedModel);
	const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, env: browserEnv(run) });
	try {
		const width = Number(process.env.PIA_VIEWPORT ?? 1440);
		const page = await browser.newPage({ viewport: { width, height: 1000 }, isMobile: width === 390, hasTouch: width === 390, serviceWorkers: "block" });
		page.setDefaultTimeout(8000);
		const errors = [], writes = [];
		page.on("pageerror", (e) => errors.push(e.message));
		page.on("request", (r) => {
			const path = new URL(r.url()).pathname;
			if (r.method() !== "GET" && !path.endsWith("/read") && (/^\/api\/(agents|rooms)(\/|$)/.test(path) || path === "/api/models/default" || path === "/api/models/picks" || path === "/api/models/test" || path === `${custom}/${a.id}` || path === `${custom}/${b.id}`)) writes.push({ path, method: r.method(), body: r.postDataJSON() });
		});
		await page.goto(`${base}/?settings=models`);
		const toggle = page.getByTestId(`service-toggle-${a.id}`);
		await toggle.click();
		const detail = page.getByTestId("relay-detail");
		const panel = page.getByTestId("relay-add-panel");
		const open = async () => {
			await detail.getByTestId("channel-tab-models").click();
			await detail.getByTestId("relay-add-open").click();
		};
		const readDraft = async () => {
			await detail.getByTestId("channel-tab-connection").click();
			return draft.inputValue();
		};
		const cancel = async () => { await panel.getByRole("button", { name: "取消", exact: true }).click(); await panel.waitFor({ state: "hidden" }); };
		const input = panel.getByTestId("relay-add-input");
		const manualPreview = panel.getByTestId("relay-add-preview");
		const submit = panel.getByTestId("relay-add-save");
		const checkbox = (id) => panel.locator('[data-testid="relay-add-directory-row"]').filter({ has: page.getByText(id, { exact: true }) }).getByRole("checkbox");
		const aPath = `${custom}/${a.id}`;
		const save = async () => {
			const [response] = await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === aPath && r.request().method() === "PUT"), submit.click()]);
			assert.ok(response.ok(), await response.text());
			await panel.waitFor({ state: "hidden" });
		};

		await detail.getByTestId("channel-tab-connection").click();
		const draft = detail.getByRole("textbox", { name: "渠道名称" });
		await draft.fill("不要保存的连接草稿");
		await open();
		await checkbox(sharedModel).check();
		assert.equal(await checkbox(existingModel).isDisabled(), true);
		const sharedRow = checkbox(sharedModel).locator("xpath=ancestor::label");
		assert.match(await sharedRow.innerText(), /识图/);
		assert.match(await sharedRow.innerText(), /思考·高/);
		await cancel();
		assert.deepEqual(await snapshot(a.id), aBefore);
		assert.deepEqual(writes, []);
		const restoredDraft = await readDraft();
		if (restoredDraft !== "不要保存的连接草稿") {
			const out = new URL("../artifacts/ux-v2-review/", import.meta.url); await mkdir(out, { recursive: true });
			await writeFile(new URL("channel-draft-failure.json", out), JSON.stringify({ expected: "不要保存的连接草稿", actual: restoredDraft, writes, persisted: await snapshot(a.id), dom: await detail.innerText() }, null, 2));
		}
		assert.equal(restoredDraft, "不要保存的连接草稿", "切换页签不得丢失未保存草稿");

		await open();
		await checkbox(sharedModel).check();
		await checkbox(skippedModel).check();
		failure.add("a");
		await panel.getByTestId("relay-fetch").click();
		assert.match(await panel.getByRole("alert").innerText(), /503/);
		assert.equal(await submit.isDisabled(), true);
		assert.deepEqual(await snapshot(a.id), aBefore);
		failure.delete("a");
		const removed = catalogs.a.pop();
		assert.equal(removed.id, skippedModel);
		await panel.getByTestId("relay-add-catalog").click();
		await panel.getByTestId("relay-fetch").click();
		await checkbox(sharedModel).waitFor();
		assert.equal(await checkbox(sharedModel).isChecked(), true);
		assert.equal(await checkbox(skippedModel).count(), 0);
		assert.match(await panel.innerText(), /将新增 1 个模型/);
		catalogs.a.push(removed);
		await panel.getByTestId("relay-add-manual").click();
		await input.fill(existingModel);
		assert.equal(await panel.getByText("当前渠道已有这个型号。", { exact: true }).count(), 1, "前端回归：手动输入重复型号需保留明确反馈");
		assert.equal(await submit.isDisabled(), true);

		// Hold an actual API response until B is previewed, then release A out of order.
		const staleId = "fixture-stale-manual-r60";
		const manualId = "fixture-manual-unlisted-r65";
		const hold = Promise.withResolvers(), inFlight = Promise.withResolvers(), done = Promise.withResolvers();
		await page.route(`**${aPath}/add-preview`, async (route) => {
			if (route.request().postDataJSON().modelId !== staleId) return route.continue();
			try {
				const response = await route.fetch();
				assert.ok(response.ok());
				inFlight.resolve();
				await hold.promise;
				await route.fulfill({ response }).catch(() => {}); // Chromium may already have aborted it.
			} catch (e) { inFlight.reject(e); }
			finally { done.resolve(); }
		});
		try {
			await input.fill(staleId);
			await Promise.race([inFlight.promise, page.waitForTimeout(8000).then(() => { throw new Error("stale preview request did not start"); })]);
			await input.fill(`  ${manualId}  `);
			await manualPreview.getByText(manualId, { exact: true }).waitFor();
		} finally { hold.resolve(); }
		await done.promise;
		assert.match(await manualPreview.innerText(), /待确认/);
		await save();
		assert.deepEqual((await snapshot(a.id)).models.map((m) => m.id), [existingModel, manualId]);
		assert.equal(await readDraft(), "不要保存的连接草稿");

		await open();
		await checkbox(sharedModel).check();
		await checkbox(extraModel).check();
		assert.equal(await checkbox(skippedModel).isChecked(), false);
		await save();
		const saved = await snapshot(a.id);
		assert.deepEqual(saved.models.slice(0, 2).map((m) => m.id), [existingModel, manualId]);
		assert.deepEqual(saved.models.slice(2).map((m) => m.id).sort(), [sharedModel, extraModel].sort());
		assert.deepEqual(saved.models[0], aBefore.models[0]);
		assert.equal(saved.name, aBefore.name);
		assert.equal(await readDraft(), "不要保存的连接草稿");
		assert.deepEqual([await snapshot(b.id), await picker(b.id)], bBefore);
		assert.deepEqual(await selection(), selectionBefore);
		assert.deepEqual(writes.map(({ path, method }) => [path, method]), [[aPath, "PUT"], [aPath, "PUT"]]);
		for (const { body } of writes) assert.ok(body.models.every((model) => !Object.hasOwn(model, "effectiveCapability")));
		assert.deepEqual(errors, []);
		assert.ok(hits.length >= 5);
		console.log("PASS browser cancel, failed refresh/retry, stale preview, manual + multi-select, connection draft and model selection unchanged");
	} finally { await browser.close(); }
});
