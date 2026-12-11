import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stableShot } from "./stable-shot.mjs";

// 复用完整设置工作台与隔离请求，验证官方 Google 账号管理、历史 RT 只读与「官方暂未提供额度查询」降级口径。
export async function checkInlineAccounts(page, base, root) {
	const shots = join(root, "artifacts/agy-inline-accounts");
	mkdirSync(shots, { recursive: true });
	let accounts = [
		{ subject: "acct_g1", email: "official-current@fixture.test", label: "官方主号", source: "google", state: "ready" },
		{ subject: "acct_g2", email: "official-alt@fixture.test", label: "备用官方号", source: "google", state: "ready" },
		{ subject: "acct_rt_old", email: "legacy-rt@fixture.test", source: "rt", state: "ready" },
	];
	let current = "acct_g1";
	let googleLogin = null;
	let reads = 0;
	const mutations = [];
	const pattern = "**/api/agy-rt-import**";
	const handler = async (route) => {
		const req = route.request();
		const path = new URL(req.url()).pathname;
		const method = req.method().toUpperCase();
		const json = (body, status = 200) => route.fulfill({ status, json: body });
		if (method === "POST") mutations.push({ path, body: req.postDataJSON?.() ?? null });
		if (path.includes("/quota")) {
			reads++;
			return json({ available: false, reason: "official_unsupported", buckets: [] });
		}
		if (path.endsWith("/google-login/start") && method === "POST") {
			googleLogin = { state: "running" };
			return json({ state: "running" });
		}
		if (path.endsWith("/google-login/cancel") && method === "POST") {
			googleLogin = { state: "cancelled" };
			return json({ state: "cancelled" });
		}
		if (path.endsWith("/switch-google") && method === "POST") {
			const subject = req.postDataJSON?.()?.subject;
			const target = accounts.find((a) => a.subject === subject && a.source !== "rt");
			if (!target) return json({ error: "invalid_account" }, 400);
			current = target.subject;
			return json({ ok: true, subject: target.subject, email: target.email, label: target.label, refreshing: true });
		}
		if (path.endsWith("/remove") && method === "POST") {
			const subject = req.postDataJSON?.()?.subject;
			if (!subject || subject === current) return json({ error: "occupied" }, 409);
			accounts = accounts.filter((a) => a.subject !== subject);
			return json({ ok: true });
		}
		if ((path === "/api/agy-rt-import" || path.endsWith("/switch")) && method === "POST") {
			return json({ error: "rt_import_deprecated" }, 410);
		}
		return json({ available: true, canAdd: true, canSwitch: true, canGoogleLogin: true, current, accounts, googleLogin });
	};
	await page.route(pattern, handler);
	const section = page.getByTestId("agy-accounts-section");
	try {
		for (const [name, theme, width] of [["desktop-light", "light", 1280], ["desktop-dark", "dark", 1280], ["mobile-390", "light", 390]]) {
			await page.setViewportSize({ width, height: 1000 });
			await page.evaluate((value) => localStorage.setItem("pia.theme", value), theme);
			await page.goto(base + "/?settings=models");
			await page.getByTestId("cli-nav-antigravity").click();
			await section.getByText("官方主号", { exact: true }).waitFor();
			await section.getByTestId("agy-accounts-quota-unsupported").waitFor();
			assert.match(await section.getByTestId("agy-accounts-quota-unsupported").innerText(), /官方暂未提供额度查询/);
			assert.doesNotMatch(await section.innerText(), /5 小时额度|周额度|额度充足|0%/);
			assert.equal(await section.getByTestId("agy-quota-refresh-all").count(), 0);
			assert.equal(await section.getByTestId("agy-account-quota").count(), 0);
			assert.equal(await section.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
			assert.equal(await section.getByLabel("刷新令牌（RT）").count(), 0);
			assert.equal(await page.getByRole("button", { name: "管理账号", exact: true }).count(), 0);
			const activeRow = section.getByRole("listitem").filter({ hasText: "官方主号" });
			assert.equal(await activeRow.getByRole("button", { name: "移除", exact: true }).isDisabled(), true);
			const rtRow = section.getByTestId("agy-rt-readonly-acct_rt_old");
			await rtRow.getByText("旧 RT（只读）", { exact: true }).waitFor();
			assert.equal(await rtRow.getByRole("button", { name: "切换到此账号" }).count(), 0, "历史 RT 行不得提供切换按钮");
			assert.equal(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true, name + " 账号区不得横向溢出");
			await section.getByRole("heading", { name: "账号管理" }).scrollIntoViewIfNeeded();
			await stableShot(page, section, join(shots, name + "-accounts.png"));
		}
		const before = reads;
		await page.waitForTimeout(2600);
		assert.equal(reads, before, "账号区不得自动轮询额度");
		await section.getByTestId("agy-google-login-add").click();
		await section.getByRole("button", { name: "取消登录", exact: true }).waitFor();
		await section.getByRole("button", { name: "取消登录", exact: true }).click();
		await section.getByText("已取消 Google 登录。").waitFor();
		const altRow = section.getByRole("listitem").filter({ hasText: "备用官方号" });
		await altRow.getByRole("button", { name: "切换到此账号", exact: true }).click();
		await section.getByText("当前账号：备用官方号", { exact: true }).waitFor();
		assert.ok(mutations.some((m) => m.path === "/api/agy-rt-import/switch-google" && m.body?.subject === "acct_g2"), "切号必须走 switch-google { subject }");
		await section.getByTestId("agy-rt-readonly-acct_rt_old").getByRole("button", { name: "移除", exact: true }).click();
		await page.getByTestId("confirm-dialog").waitFor();
		await page.getByTestId("confirm-ok").click();
		await page.waitForFunction(() => !document.querySelector('[data-testid="agy-rt-readonly-acct_rt_old"]'));
		assert.equal(mutations.some((m) => m.path === "/api/agy-rt-import" || m.path === "/api/agy-rt-import/switch"), false, "不得调用已废止的旧 RT 写/切接口");
		console.log("PASS 内联账号：官方登录/切号、历史 RT 只读与移除、官方暂未提供额度查询、零轮询、浅深色与 390 截图");
	} finally {
		await page.unroute(pattern, handler);
		await page.setViewportSize({ width: 1280, height: 900 });
	}
}
