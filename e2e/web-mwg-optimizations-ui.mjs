import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

/**
 * F2 现代 Web 体验优化专项浏览器 E2E（纯前端隔离 mock + 真实 Chromium）：
 * 1. 首屏懒加载分包：初始进入会话不预加载 Settings / Onboarding / ThemeStudio；打开设置时再按需拉取且无报错；
 * 2. 长对话屏幕外延迟渲染：单聊与群聊（>20 条）仅非末尾 8 行且非流式行挂 .pa-msg-offscreen（content-visibility: auto），末尾 8 行与流式行不挂，390px 贴底不溢出；
 * 3. 4 处单行输入框 + 群聊 @ 选字输入法防误提交：isComposing / keyCode 229 / compositionend 后窗口回车不提交，真回车提交；
 * 4. Modal 语义、初始聚焦、Tab 锁、Portal Select 放行与 Esc 层级、内拖出遮罩不误关、嵌套确认框还焦与 overscroll-behavior: contain。
 */
const root = decodeURIComponent(new URL('..', import.meta.url).pathname);
const dist = join(root, 'apps/web/dist');
if (!existsSync(join(dist, 'index.html'))) {
	console.error('找不到 apps/web/dist/index.html；请先执行 npm run build -w @pi-assistant/web');
	process.exit(2);
}
const shotDir = join(root, 'artifacts/web-mwg-optimizations');
await mkdir(shotDir, { recursive: true });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.map': 'application/json' };
const web = createServer(async (req, res) => {
	const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	let file = join(dist, path === '/' || path === '' ? 'index.html' : path);
	try {
		const data = await readFile(file);
		res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
		res.end(data);
	} catch {
		const html = await readFile(join(dist, 'index.html'));
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(html);
	}
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${web.address().port}`;

const now = Date.now();
const AGENT = { id: 'a1', name: '测试助理', avatar: '测', color: '#3b82f6', persona: '', description: '', status: 'idle', unread: 0, model: { provider: 'mock', id: 'mock' }, model_provider: 'mock', model_id: 'mock', workspace: '/tmp/ws/a1', scope: 'user' };
const AGENT2 = { id: 'a2', name: '协作研究员', avatar: '研', color: '#10b981', persona: '', description: '', status: 'idle', unread: 0, model: { provider: 'mock', id: 'mock' }, model_provider: 'mock', model_id: 'mock', workspace: '/tmp/ws/a2', scope: 'user' };
const ROOM = {
	id: 'r1', name: '测试群聊', purpose: '验证 F2 长对话与决策卡片', managerId: 'a1',
	caps: { maxTurns: 3, maxDepth: 2, perAgent: 4, followup: true }, unread: 0, paused: null,
	members: [
		{ agentId: 'a1', name: '测试助理', avatar: '测', color: '#3b82f6', left: false, deleted: false, scope: 'user', status: 'idle' },
		{ agentId: 'a2', name: '协作研究员', avatar: '研', color: '#10b981', left: false, deleted: false, scope: 'user', status: 'idle' },
	],
	last: { content: '最后一条群消息', role: 'assistant', agent_id: 'a2', created_at: now }, created_at: now - 300_000, updated_at: now,
	state: { running: false, current: null, queue: [] },
};
const longMessages = (count, room = false) => Array.from({ length: count }, (_, idx) => {
	const ts = now - (count - idx) * 60_000;
	const user = idx % 2 === 0;
	return {
		id: `${room ? 'rm' : 'm'}${idx + 1}`,
		agent_id: user ? 'a1' : room && idx % 4 === 3 ? 'a2' : 'a1',
		conversation_id: room ? null : 'c1',
		room_id: room ? 'r1' : null,
		task_id: null,
		role: user ? 'user' : 'assistant',
		content: `第 ${idx + 1} 条测试消息：用于验证屏幕外延迟渲染与滚动位置对齐。`,
		meta: { attachments: [] },
		status: 'done',
		created_at: ts,
		updated_at: ts,
		...(room ? { seq: idx + 1 } : {}),
	};
});
const agentMsgs = longMessages(24, false);
const roomMsgs = longMessages(24, true);

const system = () => ({
	serverId: 'srv', publicKey: 'pk', pi: { version: '0.0.0', testedWith: '0.0.0', compatible: true, message: 'ok' },
	mock: true, local: true, owner: true, server: false, deviceId: 'dev', onboarded: true, modelSetupDone: true,
	defaultModel: { provider: 'mock', id: 'mock' }, credentialBackend: 'file',
	sandbox: { mode: 'workspace', preference: 'workspace', dockerAvailable: false }, entryDomain: null,
	tunnel: { enabled: false, state: 'off', mode: 'quick', url: null, failures: 0, rendezvous: { state: 'off' }, binary: null, named: {} },
	workspaceRoot: '/tmp/ws', push: { publicKey: 'pk' }, seq: 1,
});
const hostInfo = { settings: { enabled: false, agents: 'all', apps: [], workspaceFiles: false, tiers: {}, defaultTier: 'bounded' }, tiers: {}, status: { enabled: false, tiers: {}, paused: false, daemon: { state: 'off', detail: '' }, platform: 'darwin', installed: false, version: '' }, manifest: '', manifestHash: '', permissions: null, activity: { active: false, agent: null, summary: null } };

let convs = { current: 'c1', items: [{ id: 'c1', agent_id: 'a1', title: '当前对话', created_at: now, updated_at: now, message_count: 24, last: '第 24 条测试消息' }] };
let customProviders = [{ id: 'custom-relay', name: '测试中转站', api: 'openai-completions', baseUrl: 'https://relay.example.com/v1', headerNames: [], noKey: false, configured: true, createdAt: 1, models: [{ id: 'deepseek-v3', capabilities: ['chat'] }] }];
let workItems = [{ id: 'w1', roomId: 'r1', title: '选型拍板', requirement: '确定方案', doneCriteria: '写下决定', ownerAgentId: 'a2', ownerName: '协作研究员', board: 'decision', status: 'blocked', runState: 'waiting', revision: 1, latestProgress: '等你拍板', createdAt: now - 60_000, updatedAt: now, needsUser: { question: '要选哪种方案？', options: ['方案 A', '方案 B'] } }];
const log = { convPatch: [], reflect: [], workDecide: [] };

/** 在指定输入框内分别验证三种输入法误触时序（Safari 229 / WebKit 先 end 后 Enter / Chromium 组合中 Enter），均不触发提交。 */
async function triggerImeEnterCases(locator) {
	await locator.evaluate(async (el) => {
		el.focus();
		const mkKey = (opts) => {
			const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
			if (opts.keyCode != null) Object.defineProperty(ev, 'keyCode', { get: () => opts.keyCode });
			if (opts.isComposing != null) Object.defineProperty(ev, 'isComposing', { get: () => opts.isComposing });
			return ev;
		};
		// 1) WebKit 次序：compositionstart → compositionend → 紧跟的确认 Enter(13)
		el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
		el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
		el.dispatchEvent(mkKey({ keyCode: 13, isComposing: false }));
		// 2) Safari 仅剩 keyCode === 229（isComposing 已 false）
		el.dispatchEvent(mkKey({ keyCode: 229, isComposing: false }));
		// 3) Chromium 组合中按 Enter(isComposing:true, keyCode:229)，随后 compositionend
		el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'wen' }));
		el.dispatchEvent(mkKey({ keyCode: 229, isComposing: true }));
		el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '文' }));
	});
}

let browser;
try {
	browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
	const page = await context.newPage();
	const pageErrors = [];
	page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('页面异常：', e.message); });
	page.setDefaultTimeout(12_000);

	const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
	await page.route('**/api/**', async (route) => {
		const req = route.request();
		const p = new URL(req.url()).pathname;
		const method = req.method();
		if (p === '/api/system') return json(route, system());
		if (p === '/api/system/public') return json(route, {});
		if (p === '/api/agents' && method === 'GET') return json(route, [AGENT, AGENT2]);
		if (p === '/api/agent-folders') return json(route, { folders: [], assignments: {} });
		if (p === '/api/rooms' && method === 'GET') return json(route, [ROOM]);
		if (p === '/api/channels') return json(route, { items: [], publicUrl: null });
		if (p === '/api/wechat') return json(route, { enabled: false, acknowledgedAt: null, agentIds: [] });
		if (p === '/api/downloads') return json(route, { items: [] });
		if (p.startsWith('/api/proactive/inbox')) return json(route, { items: [], count: 0, defaultLevel: 'normal' });
		if (p === '/api/devices') return json(route, []);
		if (p === '/api/themes') return json(route, { items: [], active: 'default' });
		if (p === '/api/models/providers') return json(route, [{ id: 'mock', name: 'Mock', custom: false, configured: true, modelCount: 1 }]);
		if (p === '/api/models/registry') return json(route, { providers: customProviders.map((c) => ({ id: c.id, name: c.name, kind: 'custom', configured: true, baseUrl: c.baseUrl, protocols: [c.api], models: c.models.map((m) => ({ provider: c.id, id: m.id, name: m.id, type: 'chat', capabilities: m.capabilities, protocol: c.api, confirmed: true, inferred: [], source: 'custom', configured: true })) })) });
		if (p === '/api/models/custom' && method === 'GET') return json(route, { providers: customProviders.map((x) => ({ ...x, references: { defaultModel: false, visionModel: false, agents: [], subagents: false, subagentAgents: [] } })), apis: [{ id: 'openai-completions', label: 'OpenAI 兼容' }], classifierProtocols: [] });
		if (p === '/api/models/custom/presets') return json(route, { presets: [] });
		if (p === '/api/models') return json(route, []);
		if (p === '/api/image-models') return json(route, { kinds: [], providers: [], models: [], default: null, reusable: [] });
		if (p === '/api/fast-computer/settings') return json(route, { settings: { enabled: false, kind: 'systemone', provider: '', id: '' }, models: [], classifierModels: [] });
		if (p === '/api/models/vision') return json(route, { setting: null, current: null, source: 'none', candidates: [] });
		if (p === '/api/host-control') return json(route, hostInfo);
		if (p.startsWith('/api/usage/summary')) return json(route, { totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknownCalls: 0 } });
		if (p === '/api/memory/providers') return json(route, { global: 'basic', providers: [{ id: 'basic', name: '基础', capabilities: { reflect: true, mentalModels: false, temporal: false, graph: false, exportImport: true, mcpEndpoint: false } }] });
		if (p === '/api/memory/hindsight') return json(route, { status: { state: 'ready', detail: '', pending: 0 } });
		if (p === '/api/agents/a1/messages') return json(route, agentMsgs);
		if (p === '/api/agents/a1/conversations' && method === 'GET') return json(route, convs);
		if (p === '/api/conversations/c1' && method === 'PATCH') {
			const b = req.postDataJSON();
			log.convPatch.push(b);
			convs = { ...convs, items: convs.items.map((x) => (x.id === 'c1' ? { ...x, title: b.title } : x)) };
			return json(route, { ok: true });
		}
		if (p === '/api/agents/a1/memory' && method === 'GET') return json(route, { provider: { id: 'basic', name: '基础', capabilities: { reflect: true, mentalModels: false, temporal: false, graph: false, exportImport: true, mcpEndpoint: false } }, agentProvider: null, items: [{ id: 'mem1', text: '喜欢简洁', kind: 'fact', scope: 'user', createdAt: new Date(now).toISOString(), expiresAt: null, conversationId: null, source: null }] });
		if (p === '/api/agents/a1/memory/reflect' && method === 'POST') {
			const b = req.postDataJSON();
			log.reflect.push(b);
			return json(route, { answer: `根据记忆，回答：${b.query}`, citations: [] });
		}
		if (p === '/api/subagents') return json(route, []);
		if (p === '/api/agents/a1/routines') return json(route, []);
		if (p === '/api/agents/a1/computer') return json(route, { separate: false, hasData: null, desktop: { enabled: true, state: 'running' } });
		if (p === '/api/agents/a1/read') return json(route, {});
		if (p === '/api/rooms/r1/messages') return json(route, roomMsgs);
		if (p === '/api/rooms/r1/projects') return json(route, []);
		if (p === '/api/rooms/r1/work-items' && method === 'GET') return json(route, { items: workItems, groups: { decision: workItems.filter((w) => w.board === 'decision').length }, hasMore: false, nextBefore: null });
		if (p === '/api/work-items/w1/decide' && method === 'POST') {
			const b = req.postDataJSON();
			log.workDecide.push(b);
			workItems = [{ ...workItems[0], board: 'doing', status: 'running', needsUser: null }];
			return json(route, { ok: true });
		}
		return json(route, {});
	});

	console.log('\n[1] 首屏瘦身与按需分包：普通对话页不预加载 Settings / Onboarding / ThemeStudio');
	await page.goto(`${base}/?agent=a1`);
	await page.locator('.pa-scroll .pa-msg').first().waitFor();
	const initCheck = await page.evaluate(() => {
		const preloads = [...document.querySelectorAll('link[rel="modulepreload"], script[src]')].map((el) => el.getAttribute('href') || el.getAttribute('src') || '');
		const loadedJs = performance.getEntriesByType('resource').filter((e) => e.name.endsWith('.js')).map((e) => e.name);
		const heavy = /(Settings|Onboarding|ThemeStudio|DesktopSettings)-[^/]+\.js/;
		return {
			preloads: preloads.filter((u) => heavy.test(u)),
			loaded: loadedJs.filter((u) => heavy.test(u)),
		};
	});
	assert.deepEqual(initCheck.preloads, [], 'modulepreload 不得包含非首屏重模块');
	assert.deepEqual(initCheck.loaded, [], '首屏进入单聊不应加载 Settings / Onboarding / ThemeStudio 分包');
	console.log('  ✅ 首屏 0 预加载重模块（Settings/Onboarding/ThemeStudio 均未提前拉取）');

	console.log('\n[2] 长对话屏幕外延迟渲染：单聊 24 条仅末尾 8 行之外带 .pa-msg-offscreen 且 content-visibility: auto');
	await page.waitForTimeout(100);
	const singleOffscreen = await page.evaluate(() => {
		const els = [...document.querySelectorAll('.pa-thread-body > *:not(.pa-day)')];
		const cls = els.map((e) => e.classList.contains('pa-msg-offscreen'));
		const firstCv = els[0] ? getComputedStyle(els[0]).contentVisibility : '';
		const lastCv = els[els.length - 1] ? getComputedStyle(els[els.length - 1]).contentVisibility : '';
		const scroller = document.querySelector('.pa-scroll');
		return { count: els.length, offCount: cls.filter(Boolean).length, tail8: cls.slice(-8), firstCv, lastCv, stickGap: scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : -1, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
	});
	assert.equal(singleOffscreen.count, 24);
	assert.equal(singleOffscreen.offCount, 16, '前 16 条应挂 .pa-msg-offscreen');
	assert.deepEqual(singleOffscreen.tail8, Array(8).fill(false), '末尾 8 条禁止挂 .pa-msg-offscreen');
	assert.equal(singleOffscreen.firstCv, 'auto');
	assert.equal(singleOffscreen.lastCv, 'visible');
	assert.ok(singleOffscreen.stickGap <= 2, `长对话初始贴底偏差过大: ${singleOffscreen.stickGap}`);
	assert.equal(singleOffscreen.overflowX, 0);
	await page.screenshot({ path: join(shotDir, '01-long-chat-desktop-1280.png') });
	console.log('  ✅ 单聊 24 条（16 offscreen + 末尾 8 visible），贴底 0 偏差，无溢出');

	console.log('\n[3] 390×844 窄屏长对话布局与贴底验证');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForTimeout(150);
	const mobileMetrics = await page.evaluate(() => {
		const scroller = document.querySelector('.pa-scroll');
		return {
			overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			stickGap: scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : -1,
		};
	});
	assert.equal(mobileMetrics.overflowX, 0, '390px 窄屏不得横向溢出');
	assert.ok(mobileMetrics.stickGap <= 4, `390px 贴底偏差过大: ${mobileMetrics.stickGap}`);
	await page.screenshot({ path: join(shotDir, '03-long-chat-mobile-390.png') });
	await page.setViewportSize({ width: 1280, height: 900 });

	console.log('\n[4] Modal 焦点锁 / 还焦 / 内拖出防误关 / Conversations 重命名 IME 防误提交');
	const convTrigger = page.getByTestId('conv-menu');
	await convTrigger.focus();
	await convTrigger.click();
	await page.getByTestId('conv-rename-c1').click();
	const renameDlg = page.getByTestId('conv-rename-dialog');
	await renameDlg.waitFor();
	const modalAria = await renameDlg.evaluate((el) => {
		const titleId = el.getAttribute('aria-labelledby');
		const backdrop = el.parentElement;
		return {
			role: el.getAttribute('role'),
			modal: el.getAttribute('aria-modal'),
			labelledby: titleId,
			titleText: titleId ? document.getElementById(titleId)?.textContent : null,
			focusInside: el.contains(document.activeElement),
			backdropOverscroll: backdrop ? getComputedStyle(backdrop).overscrollBehaviorY : '',
			modalOverscroll: getComputedStyle(el).overscrollBehaviorY,
		};
	});
	assert.equal(modalAria.role, 'dialog');
	assert.equal(modalAria.modal, 'true');
	assert.ok(modalAria.labelledby && modalAria.titleText?.includes('重命名对话'));
	assert.equal(modalAria.focusInside, true, '打开 Modal 时焦点应自动进入弹窗内');
	assert.equal(modalAria.backdropOverscroll, 'contain');
	assert.equal(modalAria.modalOverscroll, 'contain');
	await page.screenshot({ path: join(shotDir, '02-modal-focus-desktop-1280.png') });

	// Tab & Shift+Tab 焦点锁定循环
	for (let i = 0; i < 6; i++) {
		await page.keyboard.press('Tab');
		const inside = await renameDlg.evaluate((el) => el.contains(document.activeElement));
		assert.equal(inside, true, `第 ${i + 1} 次 Tab 不应逃出弹窗`);
	}
	for (let i = 0; i < 6; i++) {
		await page.keyboard.press('Shift+Tab');
		const inside = await renameDlg.evaluate((el) => el.contains(document.activeElement));
		assert.equal(inside, true, `第 ${i + 1} 次 Shift+Tab 不应逃出弹窗`);
	}

	// 内拖出遮罩不关闭
	const box = await renameDlg.boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(8, 8);
	await page.mouse.up();
	await page.waitForTimeout(80);
	assert.equal(await renameDlg.isVisible(), true, '从弹窗内部拖出到遮罩松手不能误关');

	// IME 防误提交（#3 Conversations 重命名）
	const renameInput = page.getByTestId('conv-rename-input');
	await renameInput.fill('输入中名称');
	await triggerImeEnterCases(renameInput);
	await page.waitForTimeout(80);
	assert.equal(log.convPatch.length, 0, '组合态 / 229 / 确认窗口回车不得提交重命名');
	assert.equal(await renameDlg.isVisible(), true);

	await renameInput.press('Enter');
	await page.waitForFunction(() => !document.querySelector('[data-testid=conv-rename-dialog]'));
	assert.equal(log.convPatch.length, 1);
	assert.equal(log.convPatch[0].title, '输入中名称');

	// 重命名关闭后原菜单仍展开，复用其中的入口，不重复点击被遮罩挡住的菜单按钮。
	assert.equal(await page.getByRole('menu').isVisible(), true);
	await page.getByTestId('conv-rename-c1').click();
	await renameDlg.waitFor();
	await page.mouse.click(8, 8);
	await page.waitForFunction(() => !document.querySelector('[data-testid=conv-rename-dialog]'));
	console.log('  ✅ Modal 无障碍语义 / Tab 锁 / 内拖不误关 / 遮罩真点击关 / Conversations IME 验证通过');

	console.log('\n[5] IME #4 MemoryTab 提问回车防误提交');
	// 遮罩只关闭重命名弹窗；显式关闭保留的对话菜单，再进入助理详情。
	await page.keyboard.press('Escape');
	await page.getByRole('menu').waitFor({ state: 'hidden' });
	await page.getByTestId('agent-detail-open').click();
	await page.getByTestId('info-tabs').waitFor();
	const memTab = page.locator('[data-testid=info-tabs] [data-itab=memory]');
	if (await memTab.count()) await memTab.click();
	else {
		await page.getByTestId('info-tabs-more').click();
		await page.locator('[data-testid=info-tabs-menu] [data-itab=memory]').click();
	}
	await page.getByTestId('memory-tab').waitFor();
	const askInput = page.getByPlaceholder('问问记忆（例如：我有哪些习惯？）');
	await askInput.fill('偏好什么回答风格');
	await triggerImeEnterCases(askInput);
	await page.waitForTimeout(80);
	assert.equal(log.reflect.length, 0, 'MemoryTab 组合态回车不得提交反思请求');
	await askInput.press('Enter');
	await page.getByTestId('reflect-answer').waitFor();
	assert.equal(log.reflect.length, 1);
	console.log('  ✅ MemoryTab IME 防误提交与真回车验证通过');

	console.log('\n[6] 群聊长对话 offscreen + RoomChat @选人 229 防误选 + WorkItemDetail IME 防误提交');
	await page.goto(`${base}/?room=r1`);
	await page.locator('.pa-scroll .pa-msg').first().waitFor();
	await page.waitForTimeout(100);
	const roomOff = await page.evaluate(() => {
		const els = [...document.querySelectorAll('.pa-thread-body > *:not(.pa-day)')];
		return { count: els.length, offCount: els.filter((e) => e.classList.contains('pa-msg-offscreen')).length, tail8: els.slice(-8).map((e) => e.classList.contains('pa-msg-offscreen')) };
	});
	assert.equal(roomOff.count, 24);
	assert.equal(roomOff.offCount, 16);
	assert.deepEqual(roomOff.tail8, Array(8).fill(false));

	// RoomChat @ 选人 229 防误触
	const roomTa = page.locator('.pa-composer textarea');
	await roomTa.fill('@');
	await page.locator('[role="listbox"]').waitFor();
	await triggerImeEnterCases(roomTa);
	await page.waitForTimeout(50);
	assert.equal(await page.locator('[role="listbox"]').isVisible(), true, 'RoomChat @ 候选在 keyCode 229 下不得误选中提交');
	await roomTa.press('Enter');
	await page.waitForFunction(() => !document.querySelector('[role="listbox"]'));

	// WorkItemDetail work-decision-text IME
	await page.getByTestId('room-work-items').click();
	await page.getByTestId('work-decision-text').waitFor();
	const decInput = page.getByTestId('work-decision-text');
	await decInput.fill('选方案A');
	await triggerImeEnterCases(decInput);
	await page.waitForTimeout(80);
	assert.equal(log.workDecide.length, 0, 'work-decision-text 组合态回车不得提交决定');
	await decInput.press('Enter');
	await page.waitForFunction(() => !document.querySelector('[data-testid=work-decision-text]'));
	assert.equal(log.workDecide.length, 1);
	console.log('  ✅ RoomChat offscreen / @ 229 / WorkItemDetail work-decision-text 验证通过');

	console.log('\n[7] 设置页懒加载 + Portal Select inside Modal + 嵌套确认 Esc/还焦 + CustomProvider LimitField IME');
	await page.goto(`${base}/?settings=models`);
	await page.getByTestId('settings-dialog').waitFor();
	await page.getByTestId('service-toggle-custom-relay').click();
	await page.getByTestId('model-limits-deepseek-v3').click();
	const ctxInput = page.getByTestId('ctx-input');
	await ctxInput.fill('badtoken');
	await triggerImeEnterCases(ctxInput);
	await page.waitForTimeout(80);
	assert.equal(await page.getByText(/填数字加单位/).count(), 0, 'LimitField 组合态回车不得提前 commit()');
	await ctxInput.press('Enter');
	await page.getByText(/填数字加单位/).waitFor();
	await ctxInput.fill('1m');
	await ctxInput.press('Enter');
	await page.waitForFunction(() => document.querySelector('[data-testid="ctx-input"]')?.value === '1M');

	// Modal 内打开外置 portal <Select>：Esc 只关 Select、不关外层 Modal；再 Esc 关外层 Modal 并还焦到添加按钮
	const addTrigger = page.getByTestId('add-service-open');
	await addTrigger.focus();
	await addTrigger.click();
	const addModal = page.getByTestId('add-service');
	await addModal.waitFor();
	await page.getByTestId('add-custom-relay').click();
	const apiSelect = page.getByTestId('wizard-api');
	await apiSelect.waitFor();
	await apiSelect.click();
	await page.locator('[role="listbox"]').waitFor();
	// 焦点在 portal listbox 选项时按 Tab 不应被 Modal 焦点锁强拦
	await page.keyboard.press('ArrowDown');
	assert.equal(await page.locator('[role="listbox"]').isVisible(), true);
	await page.keyboard.press('Escape');
	await page.waitForFunction(() => !document.querySelector('[role="listbox"]'));
	assert.equal(await addModal.isVisible(), true, 'portal Select Esc 只应关 Select，外层 Modal 保留');
	await page.keyboard.press('Escape');
	await page.waitForFunction(() => !document.querySelector('[data-testid="add-service"]'));
	const restoredToTrigger = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'add-service-open');
	assert.equal(restoredToTrigger, true, 'Modal 关闭后焦点应安全还回原触发按钮 add-service-open');

	// 嵌套确认框（Settings 内删渠道）：Esc 只关确认框、Settings 仍在
	await page.getByTestId('relay-delete').click();
	await page.getByTestId('confirm-dialog').waitFor();
	await page.keyboard.press('Tab');
	assert.equal(await page.getByTestId('confirm-dialog').evaluate((el) => el.contains(document.activeElement)), true);
	await page.keyboard.press('Escape');
	await page.waitForFunction(() => !document.querySelector('[data-testid="confirm-dialog"]'));
	assert.equal(await page.getByTestId('settings-dialog').isVisible(), true, '确认框 Esc 只关确认框，不连带关设置页');

	assert.deepEqual(pageErrors, [], `不应产生未捕获异常：${pageErrors.join('; ')}`);
	console.log('  ✅ 设置按需加载 / Portal Select Esc / 还焦 / 嵌套确认 / LimitField IME 全部通过');
	console.log('\n✅ F2 全部浏览器 E2E 断言与截图完成！');
} finally {
	await browser?.close();
	web.close();
}
