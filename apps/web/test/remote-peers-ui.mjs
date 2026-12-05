// Isolated Mock server + route doubles for the not-yet-integrated peer backend. No production data / model calls.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { stableShot } from '../../../e2e/fixtures/stable-shot.mjs';
import { startSearchFixture } from '../../../e2e/fixtures/chat-history-search.mjs';
const out = resolve('artifacts/remote-peer-full-takeover-web'); mkdirSync(out, { recursive: true });
const fixture = await startSearchFixture();
let browser, page;
try {
	await fixture.seedBase();
	browser = await fixture.launchBrowser();
	page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', serviceWorkers: 'block' });
	const errors = []; page.on('pageerror', e => { errors.push(e.message); console.error('PAGEERROR', e.stack); }); page.on('console', m => { if (m.type() === 'error') console.error('CONSOLE', m.text()); });
	const peer = { id: 'remote-one', name: '家里的电脑 · 长名称与中文备注', serverId: 'remote-server', baseUrl: 'https://remote.example', hasEntry: true, owner: true, createdAt: 1, lastUsedAt: null };
	let peers = [peer], fail = '', owner = true, pendingMode = false, approved = false;
	const requests = [], sockets = [];
	await page.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: async (cmd) => { (window.__testInvokes ??= []).push(cmd); return false; } }; });
	await page.route('**/api/remote-peers**', async route => {
		const req = route.request(), path = new URL(req.url()).pathname; requests.push({ path, method: req.method(), body: req.postDataJSON() });
		const json = value => route.fulfill({ json: value });
		if (path === '/api/remote-peers') return json({ peers });
		if (path === '/api/remote-peers/pair' && req.method() === 'POST') return json(pendingMode ? { status: 'pending', pendingId: 'wait', peerName: peer.name, baseUrl: peer.baseUrl } : { status: 'active', peer });
		if (path === '/api/remote-peers/pair/wait') return json(req.method() === 'DELETE' ? { ok: true } : approved ? { status: 'active', peer } : { status: 'pending' });
		if (req.method() === 'DELETE') { peers = []; return json({ ok: true }); }
		if (req.method() === 'PATCH') { peer.name = req.postDataJSON().name; return json({ peer }); }
		return json({ ok: true });
	});
	await page.route('**/peer/remote-one/**', async route => {
		const req = route.request(), path = new URL(req.url()).pathname.replace('/peer/remote-one', '');
		requests.push({ path: '/peer/remote-one' + path, method: req.method(), body: req.postDataJSON() });
		if (path.match(/^\/api\/devices\/request\/(approve|reject)$/)) return route.fulfill({ json: { ok: true } });
		if (fail) return route.fulfill({ status: fail === 'unauthorized' ? 401 : 502, headers: fail === 'unauthorized' ? { 'x-pia-peer-auth-error': '1' } : {}, json: { message: fail } });
		const response = await route.fetch({ url: req.url().replace('/peer/remote-one', '') });
		if (path === '/api/system') {
			const system = await response.json();
			return route.fulfill({ json: { ...system, deviceId: 'remote-device', owner, local: owner, app: { version: 'remote-test', launcher: 'desktop' } } });
		}
		return route.fulfill({ response });
	});
	await page.routeWebSocket('**/peer/remote-one/ws', socket => { sockets.push(socket); socket.send(JSON.stringify({ type: 'hello' })); });
	await page.goto(fixture.base);
	const composer = page.getByTestId('main-conversation').locator('textarea');
	await composer.fill('本机草稿，不发送');
	await page.getByTestId('remote-peer-switch').click(); await page.keyboard.press('Escape');
	assert.equal(await page.getByTestId('remote-peer-switch').evaluate(el => document.activeElement === el), true);
	await page.getByTestId('remote-peer-switch').click();
	await page.getByTestId('remote-peer-menu').getByRole('button', { name: peer.name, exact: true }).click();
	await page.getByTestId('remote-peer-banner').waitFor();
	await composer.waitFor(); assert.equal(await composer.inputValue(), ''); await composer.fill('远端草稿，不发送');
	await page.getByTestId('remote-peer-back-local').click(); await composer.waitFor(); assert.equal(await composer.inputValue(), '本机草稿，不发送');
	await page.getByTestId('remote-peer-switch').click(); await page.getByTestId('remote-peer-menu').getByRole('button', { name: peer.name, exact: true }).click();
	await composer.waitFor(); assert.equal(await composer.inputValue(), '远端草稿，不发送');
	console.log('PASS whole-app peer switch, same-id draft isolation, local restore');
	await page.getByRole('button', { name: '设置', exact: true }).click();
	await page.getByTestId('settings-nav').locator('button[data-tab=about]').click();
	await page.getByText('更新对方电脑的应用请在对方电脑上操作', { exact: true }).waitFor();
	assert.equal(await page.getByTestId('about-version').textContent(), 'remote-test');
	assert.equal((await page.evaluate(() => window.__testInvokes ?? [])).filter(cmd => cmd.startsWith('app_update_')).length, 0);
	await page.evaluate(() => document.documentElement.classList.add('macos-tauri'));
	await stableShot(page, page.getByTestId('settings-dialog'), resolve(out, 'remote-settings-light.png'));
	const bannerBox = await page.getByTestId('remote-peer-banner').boundingBox(); const settingsBox = await page.getByTestId('settings-dialog').boundingBox();
	assert.ok(settingsBox.y >= bannerBox.height - 1, 'settings must not cover peer banner');
	await page.getByTestId('settings-back').click();
	owner = false; sockets.at(-1).send(JSON.stringify({ type: 'devices.changed' }));
	await page.getByTestId('remote-peer-banner').getByText('日常权限', { exact: true }).waitFor();
	owner = true; sockets.at(-1).send(JSON.stringify({ type: 'devices.changed' })); await page.getByTestId('remote-peer-banner').getByText('完全控制', { exact: true }).waitFor();
	console.log('PASS updater local-shell guard, full-screen settings banner, live permission changes');
	fail = 'unauthorized'; await page.reload(); await page.getByTestId('remote-peer-recovery').waitFor();
	assert.equal(await page.getByTestId('unpaired').count(), 0); await page.getByText('授权已被对方撤销', { exact: true }).waitFor();
	await page.evaluate(() => { document.documentElement.classList.add('dark'); document.documentElement.dataset.mode = 'dark'; });
	await stableShot(page, page.getByTestId('remote-peer-recovery'), resolve(out, 'remote-revoked-dark.png'));
	fail = ''; await page.getByRole('button', { name: '重试连接', exact: true }).click(); await composer.waitFor();
	fail = 'offline'; await page.reload(); await page.getByTestId('remote-peer-recovery').waitFor(); await page.getByText('连不上对方电脑', { exact: true }).waitFor();
	await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.getByTestId('remote-peer-banner').count(), 1); await stableShot(page, page.getByTestId('remote-peer-recovery'), resolve(out, 'remote-offline-390.png'));
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
	await page.getByTestId('remote-peer-back-local').click(); await composer.waitFor();
	console.log('PASS revoked/offline recovery, persistent return-local, session refresh, 390px overflow');
	fail = ''; await page.setViewportSize({ width: 1440, height: 960 });
	await page.getByTestId('remote-peer-switch').click(); await page.getByTestId('remote-peer-add').click();
	await stableShot(page, page.getByTestId('remote-peer-connect'), resolve(out, 'remote-connect-link.png'));
	await page.getByLabel('配对链接', { exact: true }).fill('https://remote.example/pair#fixture');
	pendingMode = true; await page.getByRole('button', { name: '连接电脑', exact: true }).click();
	await page.getByText('正在等待对方电脑批准', { exact: false }).waitFor();
	await page.getByRole('button', { name: '取消连接', exact: true }).click();
	assert.ok(requests.some(r => r.path === '/api/remote-peers/pair/wait' && r.method === 'DELETE'));
	await page.getByTestId('remote-peer-switch').click(); await page.getByTestId('remote-peer-add').click();
	await page.getByRole('button', { name: '手动输入地址 + 8 位配对码', exact: true }).click();
	await page.getByLabel('电脑地址', { exact: true }).fill(peer.baseUrl); await page.getByLabel('8 位配对码', { exact: true }).fill('12345678');
	await page.getByRole('button', { name: '连接电脑', exact: true }).click(); approved = true;
	await page.getByTestId('remote-peer-banner').waitFor(); await composer.waitFor();
	assert.ok(requests.some(r => r.path === '/api/remote-peers/pair' && r.body?.url === peer.baseUrl && r.body?.code === '12345678'));
	console.log('PASS pair-link pending cancellation, manual pairing poll approval and automatic switch');
	for (const [label, expected] of [['允许（日常使用）', false], ['允许并授予完全控制', true], ['拒绝', null]]) {
		sockets.at(-1).send(JSON.stringify({ type: 'device.pending', device: { id: 'request', name: '待批准电脑', platform: 'MacIntel', status: 'pending' } }));
		await page.getByRole('dialog', { name: '新设备请求连接' }).getByRole('button', { name: label, exact: true }).click();
		await page.getByRole('dialog', { name: '新设备请求连接' }).waitFor({ state: 'hidden' });
		const req = requests.filter(r => r.path.endsWith(expected === null ? '/request/reject' : '/request/approve')).at(-1);
		assert.ok(req); if (expected !== null) assert.equal(req.body.owner, expected);
	}
	console.log('PASS device approval dialog: everyday, full-control, reject explicit proxied requests');
	await page.getByTestId('remote-peer-back-local').click(); await composer.waitFor();
	await page.route('**/api/devices', route => route.fulfill({ json: [
		{ id: 'active', name: '已授权电脑', platform: 'MacIntel', status: 'active', owner: false, created_at: 1 },
		{ id: 'pending', name: '待确认电脑', platform: 'MacIntel', status: 'pending', created_at: 1 }
	] }));
	await page.route('**/api/devices/active/owner', route => { assert.equal(route.request().postDataJSON().owner, true); return route.fulfill({ json: { ok: true } }); });
	await page.route('**/api/devices/pending/approve', route => { assert.equal(route.request().postDataJSON().owner, true); return route.fulfill({ json: { ok: true } }); });
	await page.getByRole('button', { name: '设置', exact: true }).click(); await page.getByTestId('settings-nav').locator('button[data-tab=remote]').click();
	await page.getByTestId('device-owner').click(); await page.getByTestId('device-approve-owner').click();
	console.log('PASS desktop device list exposes full-control grant and full-control pending approval');
	await page.getByTestId('pre-approved').check(); await page.getByTestId('pre-approved-owner').check();
	await page.route('**/api/pair/start', async route => { assert.deepEqual(route.request().postDataJSON(), { preApproved: true, owner: true }); await route.fulfill({ json: { url: 'https://remote.example/pair#fake', shortCode: '12345678', qr: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', expiresAt: Date.now() + 60000, remote: true } }); });
	await page.getByRole('button', { name: '生成配对二维码', exact: false }).click(); await page.getByRole('button', { name: '复制配对链接', exact: false }).waitFor();
	console.log('PASS preapproved owner opt-in explicit request and visible copy-link action');
	assert.deepEqual(errors, []); console.log('PASS browser page errors = 0');
} catch (error) { console.error(error); console.error(await page?.locator('body').innerText().catch(() => '')); console.error(fixture.server.logs().slice(-3000)); await page?.screenshot({ path: resolve(out, 'failure.png') }).catch(() => {}); throw error; } finally { await browser?.close(); await fixture.server.stop(); fixture.cleanup(); }
