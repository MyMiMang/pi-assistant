import assert from "node:assert/strict";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 7) 上下文圆圈首帧直出、冷加载占位、内存缓存秒显与 running 切换不卸载专项验证（复用纯前端 fixture）。
 */
export async function runInstantLoadingChecks({ page, agents, makeQuotas, quotaRequests, openRing, selectAgent, quotaReady, setDelays, setOverride, getWs }) {
	await page.setViewportSize({ width: 1440, height: 900 });
	const closePopIfOpen = async () => {
		const pop = page.getByTestId("context-pop");
		if (await pop.isVisible().catch(() => false)) {
			await page.getByTestId("context-ring").click();
			await pop.waitFor({ state: "hidden" });
		}
	};
	const switchAgentInPage = async (agent) => {
		await closePopIfOpen();
		const ctxDone = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/conversations/${agent.conversation_id}/context`);
		await page.locator('[data-testid="sidebar-agent"]').filter({ hasText: agent.name }).first().click();
		await ctxDone;
	};

	// 7a) 首帧复用 initialContext + 已知支持渠道冷加载占位 + 未知渠道绝不闪占位
	await Promise.all([
		page.waitForResponse((r) => new URL(r.url()).pathname === `/api/conversations/${agents[0].conversation_id}/context`),
		selectAgent(agents[0]),
	]);
	await page.waitForFunction(() => document.querySelector('[data-testid="context-ring"]')?.getAttribute("data-percent") === "12");
	setDelays({ contextMs: 260, quotaMs: 260 });
	const qCountBeforeCold = quotaRequests.length;
	await page.getByTestId("context-ring").click();
	let pop = page.getByTestId("context-pop");
	await pop.waitFor();
	assert.match(await pop.innerText(), /已用 24\.5k \/ 200k/);
	const coldAgy = pop.getByTestId("context-quota-section");
	await coldAgy.waitFor();
	assert.equal(await coldAgy.getAttribute("data-status"), "loading");
	assert.match(await coldAgy.innerText(), /渠道额度/);
	assert.match(await coldAgy.innerText(), /正在读取额度…/);
	assert.equal(quotaRequests.length, qCountBeforeCold + 1, "应由 initialContext 立即挂载并发出 /api/quota，不得等内部 /context 串行返回");
	await quotaReady(pop).waitFor();
	assert.equal(await coldAgy.getAttribute("data-status"), "unavailable");
	assert.equal(await coldAgy.getAttribute("data-reason"), "official_unsupported");
	assert.match(await coldAgy.innerText(), /官方暂未提供额度查询/);
	assert.doesNotMatch(await coldAgy.innerText(), /官方未提供额度查询/);
	assert.equal(await coldAgy.getByTestId("context-quota-refresh").count(), 0);
	assert.doesNotMatch(await coldAgy.innerText(), /85%/);

	// unavailable 状态不写入缓存：关闭重开仍进入加载并再发一次请求，绝不闪出旧额度
	await closePopIfOpen();
	const qCountBeforeAgyReopen = quotaRequests.length;
	await page.getByTestId("context-ring").click();
	pop = page.getByTestId("context-pop");
	await pop.waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").getAttribute("data-status"), "loading");
	assert.equal(quotaRequests.length, qCountBeforeAgyReopen + 1);
	await quotaReady(pop).waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").getAttribute("data-status"), "unavailable");

	// 切到被动渠道（未刷新页面）：首帧立刻显示「渠道限额 + 正在读取限额…」
	setDelays({ contextMs: 0, quotaMs: 0 });
	await switchAgentInPage(agents[2]);
	await page.waitForFunction(() => document.querySelector('[data-testid="context-ring"]')?.getAttribute("data-percent") === "12");
	setDelays({ contextMs: 0, quotaMs: 260 });
	await page.getByTestId("context-ring").click();
	pop = page.getByTestId("context-pop");
	await pop.waitFor();
	const coldPassive = pop.getByTestId("context-quota-section");
	await coldPassive.waitFor();
	assert.equal(await coldPassive.getAttribute("data-status"), "loading");
	assert.match(await coldPassive.innerText(), /渠道限额/);
	assert.match(await coldPassive.innerText(), /正在读取限额…/);
	await quotaReady(pop).waitFor();
	assert.equal(await coldPassive.getAttribute("data-status"), "empty");

	// 切到未知渠道（custom-relay）：在请求等待期间和返回后始终不显示加载占位
	setDelays({ contextMs: 0, quotaMs: 0 });
	await switchAgentInPage(agents[5]);
	await page.waitForFunction(() => document.querySelector('[data-testid="context-ring"]')?.getAttribute("data-percent") === "12");
	setDelays({ contextMs: 0, quotaMs: 260 });
	const unknownReq = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/quota" && new URL(r.url()).searchParams.get("provider") === "custom-relay");
	await page.getByTestId("context-ring").click();
	pop = page.getByTestId("context-pop");
	await pop.waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").count(), 0, "未知渠道在请求进行中绝不得闪出加载占位");
	await sleep(80);
	assert.equal(await pop.getByTestId("context-quota-section").count(), 0, "未知渠道等待期间仍不得显示加载占位");
	await unknownReq;
	await pop.getByTestId("context-compact").waitFor();
	assert.equal(await pop.getByTestId("context-quota-section").count(), 0);

	// 7b) 关闭弹窗再打开命中内存缓存秒显，并后台静默刷新；404 时立即清除缓存隐藏（使用 Codex 主动渠道）
	setOverride(null);
	setDelays({ contextMs: 0, quotaMs: 0 });
	await switchAgentInPage(agents[1]);
	await page.waitForFunction(() => document.querySelector('[data-testid="context-ring"]')?.getAttribute("data-percent") === "12");
	pop = await openRing();
	await quotaReady(pop).waitFor();
	await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-window-5h"]')?.textContent?.includes("78%"));
	await closePopIfOpen();
	setDelays({ contextMs: 0, quotaMs: 280 });
	setOverride((provider) => {
		if (provider !== "codex") return null;
		const snap = structuredClone(makeQuotas().codex);
		snap.windows.find((w) => w.id === "5h").remainingFraction = 0.66;
		return { body: snap };
	});
	const beforeCacheReopen = quotaRequests.length;
	const warmRefreshDone = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/quota" && new URL(r.url()).searchParams.get("provider") === "codex");
	await page.getByTestId("context-ring").click();
	pop = page.getByTestId("context-pop");
	await pop.waitFor();
	const cachedSec = pop.getByTestId("context-quota-section");
	await cachedSec.waitFor();
	assert.equal(await cachedSec.getAttribute("data-status"), "ok");
	assert.match(await cachedSec.innerText(), /78%/);
	assert.equal(quotaRequests.length, beforeCacheReopen + 1, "命中缓存秒显的同时仍应在后台发一次 GET /api/quota");
	await warmRefreshDone;
	await page.waitForFunction(() => document.querySelector('[data-testid="context-quota-window-5h"]')?.textContent?.includes("66%"));

	// 关闭再打开，遇到 404 时立即清除缓存并隐藏
	await closePopIfOpen();
	setDelays({ contextMs: 0, quotaMs: 150 });
	setOverride(() => ({ httpStatus: 404, body: { error: "not_found" } }));
	const err404 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/quota" && new URL(r.url()).searchParams.get("provider") === "codex");
	await page.getByTestId("context-ring").click();
	await pop.waitFor();
	assert.match(await pop.getByTestId("context-quota-section").innerText(), /66%/);
	await err404;
	await pop.getByTestId("context-quota-section").waitFor({ state: "hidden" });
	await closePopIfOpen();
	const second404 = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/quota" && new URL(r.url()).searchParams.get("provider") === "codex");
	await page.getByTestId("context-ring").click();
	await pop.waitFor();
	assert.doesNotMatch(await pop.innerText(), /66%/, "404 清除缓存后不得再次秒显旧缓存");
	await second404;
	await pop.getByTestId("context-quota-section").waitFor({ state: "hidden" });

	// 7c) running 切换期间 ContextDetails 保留上下文且绝不卸载 ProviderQuotaSection
	setOverride(null);
	setDelays({ contextMs: 0, quotaMs: 0 });
	await selectAgent(agents[1]);
	pop = await openRing();
	await quotaReady(pop).waitFor();
	await page.evaluate(() => {
		window.__quotaEl = document.querySelector('[data-testid="context-quota-section"]');
	});
	setDelays({ contextMs: 280, quotaMs: 0 });
	const ws = getWs();
	assert.ok(ws, "应已建立受控测试 WebSocket 连接");
	const runningCtxRes = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/conversations/${agents[1].conversation_id}/context`);
	ws.send(JSON.stringify({ type: "agent.status", agentId: agents[1].id, status: "running" }));
	await page.waitForFunction(() => document.querySelector('[data-testid="context-compact"]')?.hasAttribute("disabled"));
	for (let i = 0; i < 4; i++) {
		const snapCheck = await page.evaluate(() => {
			const el = document.querySelector('[data-testid="context-quota-section"]');
			const text = document.querySelector('[data-testid="context-pop"]')?.textContent ?? "";
			return { sameNode: el === window.__quotaEl, status: el?.getAttribute("data-status"), hasContext: text.includes("24.5k / 200k") };
		});
		assert.equal(snapCheck.sameNode, true, "running=true 刷新期间 ProviderQuotaSection DOM 节点绝不能被卸载重建");
		assert.equal(snapCheck.status, "ok", "running=true 期间绝不能闪回 loading");
		assert.equal(snapCheck.hasContext, true, "running=true 期间上下文内容绝不能清空");
		await sleep(50);
	}
	await runningCtxRes;
	const idleCtxRes = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/conversations/${agents[1].conversation_id}/context`);
	ws.send(JSON.stringify({ type: "agent.status", agentId: agents[1].id, status: "idle" }));
	await page.waitForFunction(() => !document.querySelector('[data-testid="context-compact"]')?.hasAttribute("disabled"));
	await idleCtxRes;
	const afterIdleSame = await page.evaluate(() => document.querySelector('[data-testid="context-quota-section"]') === window.__quotaEl);
	assert.equal(afterIdleSame, true, "running=false 后 ProviderQuotaSection DOM 节点仍应保持同一实例");
	setDelays({ contextMs: 0, quotaMs: 0 });
}
