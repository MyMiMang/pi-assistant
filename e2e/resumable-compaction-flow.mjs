/** Reuses current-model-compaction-ui's temp server, browser and local SSE fixture. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { stableShot } from "./fixtures/stable-shot.mjs";

export function resumableCompactionScenario({ oversized = false } = {}) {
	let calls = 0, release;
	const completedBefore = oversized ? 1 : 2, blockedCall = oversized ? 2 : 3;
	const sources = new Set();
	const gate = new Promise(resolve => { release = resolve; });
	return {
		async summary(input) {
			if (oversized && input.includes("<conversation>")) {
				assert.ok(!sources.has(input), "已生成段落不能重复发送原历史"); sources.add(input);
			}
			if (oversized && ++calls === 1) return "已生成摘要标记；项目代号青竹；停止部署；a.ts 待验收。" + "合成事实\n".repeat(1500);
			if (!oversized) calls++;
			if (oversized && calls <= 3) {
				assert.match(input, /<summary-to-shorten>/); assert.match(input, /已生成摘要标记/);
				assert.doesNotMatch(input, /<conversation>/);
			}
			if (calls === blockedCall) await gate;
			return "已整理：项目代号青竹；保留停止部署的要求；a.ts 已修改，接下来验收。";
		},
		release,
		async verify({ page, dialog, j, cid, out, wait, restart, before }) {
			await wait(() => calls === blockedCall, "等待在途请求，已有结果已保存");
			if (before) {
				await stableShot(page, dialog, join(out, "before-progress.png"));
				await j(`/api/conversations/${cid}/compact/cancel`, "POST"); release();
				return;
			}
			const card = dialog.getByTestId("compaction-progress");
			await wait(async () => (await card.count()) > 0 && new RegExp(`${completedBefore} / \\d+ 段`).test(await card.innerText()), "弹窗显示已存段数");
			await stableShot(page, dialog, join(out, "after-progress.png"));
			await page.reload();
			const chat = page.getByTestId("main-conversation");
			const persisted = chat.getByTestId("compaction-progress").last();
			await persisted.waitFor();
			assert.match(await persisted.innerText(), new RegExp(`${completedBefore} / \\d+ 段`));
			assert.match(await persisted.innerText(), oversized ? /正在收短已存摘要/ : /正在整理上下文/);
			await stableShot(page, persisted, join(out, "after-refresh.png"));
			await persisted.getByRole("button", { name: "暂停整理", exact: true }).click(); release();
			await wait(async () => (await persisted.innerText()).includes("整理已暂停"), "停止后保留前两段");
			assert.equal(calls, blockedCall, "取消后不再请求下一段");
			await restart();
			await page.reload(); await persisted.waitFor();
			assert.match(await persisted.innerText(), /整理已暂停/);
			if (oversized) assert.match(await persisted.innerText(), /生成结果已保存/);
			await page.getByTestId("context-ring").click();
			await page.getByTestId("context-compact").click();
			await page.getByTestId("compact-instructions").fill("保留代号、停止指令和待办");
			await page.getByTestId("compact-focus").click();
			assert.equal(await page.getByTestId("compact-question").count(), 0);
			await dialog.waitFor({ state: "hidden" });
			await page.getByTestId("context-ring").click();
			const complete = chat.getByTestId("compaction-progress").last();
			await wait(async () => (await complete.innerText()).includes("上下文已整理"), "最终摘要已提交");
			const text = await complete.innerText();
			const [, completed, total] = /(\d+) \/ (\d+) 段/.exec(text);
			assert.equal(completed, total);
			assert.match(text, new RegExp(`本次接续 ${completedBefore} 段已存进度`));
			assert.equal(calls, Number(total) + (oversized ? 2 : 1), "只有取消的在途段重发，成功段不重复");
			await stableShot(page, complete, join(out, "after-complete.png"));
			await page.setViewportSize({ width: 390, height: 844 });
			await complete.scrollIntoViewIfNeeded();
			assert.ok((await complete.boundingBox()).width <= 390);
			await stableShot(page, complete, join(out, "after-mobile.png"));
			console.log(`PASS：进度持久显示、刷新、取消、重启后续跑 ${total} 段，成功段未重复。`);
		},
	};
}
