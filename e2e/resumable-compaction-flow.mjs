/** Reuses current-model-compaction-ui's temp server, browser and local SSE fixture. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { stableShot } from "./fixtures/stable-shot.mjs";

export function resumableCompactionScenario() {
	let calls = 0, release;
	const gate = new Promise(resolve => { release = resolve; });
	return {
		async summary() {
			if (++calls === 3) await gate;
			return "已整理：项目代号青竹；保留停止部署的要求；a.ts 已修改，接下来验收。";
		},
		release,
		async verify({ page, dialog, j, cid, out, wait, restart, before }) {
			await wait(() => calls === 3, "第三段等待，本地前两段已完成");
			if (before) {
				await stableShot(page, dialog, join(out, "before-progress.png"));
				await j(`/api/conversations/${cid}/compact/cancel`, "POST"); release();
				return;
			}
			const card = dialog.getByTestId("compaction-progress");
			await wait(async () => (await card.count()) > 0 && /2 \/ \d+ 段/.test(await card.innerText()), "弹窗进度 2 段");
			await stableShot(page, dialog, join(out, "after-progress.png"));
			await page.reload();
			const chat = page.getByTestId("main-conversation");
			const persisted = chat.getByTestId("compaction-progress").last();
			await persisted.waitFor();
			assert.match(await persisted.innerText(), /2 \/ \d+ 段/);
			assert.match(await persisted.innerText(), /正在整理上下文/);
			await stableShot(page, persisted, join(out, "after-refresh.png"));
			await persisted.getByRole("button", { name: "暂停整理", exact: true }).click(); release();
			await wait(async () => (await persisted.innerText()).includes("整理已暂停"), "停止后保留前两段");
			assert.equal(calls, 3, "取消后不再请求下一段");
			await restart();
			await page.reload(); await persisted.waitFor();
			assert.match(await persisted.innerText(), /整理已暂停/);
			await page.getByTestId("context-ring").click();
			await page.getByTestId("context-compact").click();
			await page.getByTestId("compact-instructions").fill("保留代号、停止指令和待办");
			await page.getByTestId("compact-focus").click();
			const question = page.getByTestId("compact-question");
			await question.waitFor();
			assert.match(await question.innerText(), /已恢复 2 段进度/);
			await stableShot(page, dialog, join(out, "after-resume-confirm.png"));
			await question.getByRole("button", { name: "继续整理", exact: true }).click();
			await dialog.waitFor({ state: "hidden" });
			await page.getByTestId("context-ring").click();
			const complete = chat.getByTestId("compaction-progress").last();
			await wait(async () => (await complete.innerText()).includes("上下文已整理"), "最终摘要已提交");
			const text = await complete.innerText();
			const [, completed, total] = /(\d+) \/ (\d+) 段/.exec(text);
			assert.equal(completed, total);
			assert.match(text, /本次接续 2 段已存进度/);
			assert.equal(calls, Number(total) + 1, "只有取消的在途段重发，成功段不重复");
			await stableShot(page, complete, join(out, "after-complete.png"));
			await page.setViewportSize({ width: 390, height: 844 });
			await complete.scrollIntoViewIfNeeded();
			assert.ok((await complete.boundingBox()).width <= 390);
			await stableShot(page, complete, join(out, "after-mobile.png"));
			console.log(`PASS：进度持久显示、刷新、取消、重启后续跑 ${total} 段，成功段未重复。`);
		},
	};
}
