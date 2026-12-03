import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stableShot } from "./stable-shot.mjs";

// 复用完整设置工作台与隔离请求，不接触真实登录或凭据。
export async function checkInlineAccounts(page, base, root) {
	const shots = join(root, "artifacts/agy-inline-accounts");
	mkdirSync(shots, { recursive: true });
	const accounts = [
		{ subject: "a", email: "current@fixture.test", source: "google", state: "ready" },
		{ subject: "b", email: "another-long-account@fixture.test", source: "rt", state: "ready" },
	];
	let current = accounts[0], googleLogin = null, reads = 0;
	const quota = { status: "ok", tier: "Pro", groups: [{ id: "claude", label: "Claude & GPT", models: [], remainingFraction: 0.8, buckets: [
		{ id: "weekly", label: "周额度", window: "weekly", remainingFraction: 0.62 },
		{ id: "5h", label: "5 小时额度", window: "5h", remainingFraction: 0.85 },
	] }] };
	const pattern = "**/api/agy-rt-import**";
	const handler = async route => {
		const path = new URL(route.request().url()).pathname;
		const json = body => route.fulfill({ json: body });
		if (path.includes("/quota")) {
			reads++;
			return json({ activeKey: current?.subject ?? "__default__", quotas: { a: quota, b: quota, ...(!current ? { __default__: quota } : {}) } });
		}
		if (path.endsWith("/google-login/start")) googleLogin = { state: "running" };
		if (path.endsWith("/google-login/cancel")) googleLogin = { state: "cancelled" };
		if (path.endsWith("/switch-google")) current = null;
		return json({ available: true, canAdd: true, canGoogleLogin: true, current, accounts, googleLogin });
	};
	await page.route(pattern, handler);
	const section = page.getByTestId("agy-accounts-section");
	try {
		for (const [name, theme, width] of [["desktop-light", "light", 1280], ["desktop-dark", "dark", 1280], ["mobile-390", "light", 390]]) {
			await page.setViewportSize({ width, height: 1000 });
			await page.evaluate(value => localStorage.setItem("pia.theme", value), theme);
			await page.goto(base + "/?settings=models");
			await page.getByTestId("cli-nav-antigravity").click();
			await section.getByText("current@fixture.test", { exact: true }).waitFor();
			await section.getByText("5 小时额度 85%", { exact: true }).first().waitFor();
			assert.equal(await page.getByTestId("agy-quota-summary").count(), 1);
			assert.equal(await section.getByTestId("agy-account-quota").count(), 2);
			assert.equal(await page.getByRole("button", { name: "管理账号", exact: true }).count(), 0);
			assert.equal(await section.getByRole("listitem").first().getByRole("button", { name: "移除", exact: true }).isDisabled(), true);
			await section.getByRole("button", { name: "用 RT 导入账号", exact: true }).click();
			const input = section.getByLabel("刷新令牌（RT）");
			assert.equal(await input.getAttribute("type"), "password");
			assert.equal(await input.getAttribute("autocomplete"), "new-password");
			await input.scrollIntoViewIfNeeded();
			assert.equal(await section.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, name + " 账号区不得横向溢出");
			await stableShot(page, input, join(shots, name + "-rt.png"));
			await section.getByRole("heading", { name: "账号管理" }).scrollIntoViewIfNeeded();
			await stableShot(page, section, join(shots, name + "-accounts.png"));
		}
		const before = reads;
		await page.waitForTimeout(2600);
		assert.equal(reads, before, "账号区不得自动轮询额度");
		await section.getByRole("button", { name: "取消添加" }).click();
		await section.getByRole("button", { name: "用 Google 登录添加" }).click();
		await section.getByRole("button", { name: "取消登录" }).waitFor();
		assert.equal(await section.getByRole("button", { name: "用 RT 导入账号" }).count(), 0);
		await section.getByRole("button", { name: "取消登录" }).click();
		await section.getByText("已取消 Google 登录。").waitFor();
		await section.getByRole("button", { name: "切回原 Google 登录" }).click();
		await section.getByText("原 Google 登录（当前使用）").waitFor();
		assert.equal(await page.getByTestId("agy-quota-summary").count(), 1);
		assert.equal(await section.getByTestId("agy-account-quota").count(), 3);
		console.log("PASS 内联账号：额度去重 / 默认账号 / 零轮询 / Google 取消 / RT 表单 / 浅深色与 390 截图");
	} finally {
		await page.unroute(pattern, handler);
		await page.setViewportSize({ width: 1280, height: 900 });
	}
}
