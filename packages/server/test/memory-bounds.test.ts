import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { bgLimits, BgDetached, getJob, listJobs, pruneFinishedJobs, resetJobs, runningJobs, tailOf, withBackground } from "../src/bg-jobs.ts";
import { _cardSyncSnapshot, _resetCardSync, syncTaskCard, type TaskRow } from "../src/agent-runtime/rows.ts";
import { _roomOfConvSize, forgetRoomConversation, roomOfConversation } from "../src/messages.ts";
import { _compactionSelectionKeys, compactionSelectionSignal } from "../src/agent-runtime/compaction-selection.ts";
import { disposeConversationRuntime, disposeRuntime, runtime } from "../src/agent-runtime/agent-runtime.ts";
import { pendingUpdates } from "../src/agent-runtime/skill-suggest.ts";
import { createConversation } from "../src/conversations.ts";
import { db, now } from "../src/db.ts";
import { _roomCollabHas, wakeManager } from "../src/rooms/collab.ts";
import { _roomQueueStats, clearBg, setBg, setTidying } from "../src/rooms/queue.ts";
import { createRoom, deleteRoom } from "../src/rooms/crud.ts";
import { _desktopTicketCount, desktopPause, forgetAgentComputer, issueTicket } from "../src/desktop.ts";
import { _advanceEpochSize, cancelAdvances } from "../src/proactive-advance.ts";
import { _roundAllowSize, buildWorkCorrectionContext, clearRoomRoundAllow } from "../src/work-items/correction.ts";
import { _downloadTrackingSize, notifyDownload, registerDownload, unregisterDownload } from "../src/downloads.ts";
import { _finishedAtSize, _markFinished } from "../src/pet/index.ts";
import { initModels, models } from "../src/models.ts";
import { registerMockProvider } from "../src/pi-adapter/mock-provider.ts";
import { memoryCredentialStore } from "./in-memory-credentials.ts";
import { getNativeSessionContext } from "../src/pi-adapter/cli-models/session-context.ts";

const makeBgJob = async (ownerKey: string, durationMs: number, out = "ok") => {
	let resolveExec!: (v: { exitCode: number }) => void;
	const ops = {
		exec: async (_c: string, _cwd: string, o: { onData: (d: Buffer) => void; signal?: AbortSignal }) => {
			o.onData(Buffer.from(out));
			return new Promise<{ exitCode: number }>((resolve) => {
				resolveExec = resolve;
				if (durationMs >= 0) setTimeout(() => resolve({ exitCode: 0 }), durationMs);
				o.signal?.addEventListener("abort", () => resolve({ exitCode: 137 }), { once: true });
			});
		},
	};
	const err = await withBackground(ops as never, { key: ownerKey, agentId: "a-bg", conversationId: ownerKey })
		.exec("fake", "/", { onData: () => {} } as never)
		.catch((e: unknown) => e);
	assert.ok(err instanceof BgDetached);
	return { id: (err as BgDetached).job.id, finishNow: () => resolveExec({ exitCode: 0 }) };
};

test("bg-jobs：终结作业按 maxFinished 与 TTL 淘汰，绝不淘汰 running 作业", async () => {
	const saved = { ...bgLimits };
	bgLimits.afterMs = 15;
	bgLimits.maxFinished = 3;
	bgLimits.retainMs = 60_000;
	bgLimits.pruneIntervalMs = 0;
	try {
		const owner = "conv:bounds-bg";
		const live = await makeBgJob(owner, -1, "still-running");
		const ids: string[] = [];
		for (let i = 0; i < 5; i++) {
			const j = await makeBgJob(owner, -1, `out-${i}`);
			ids.push(j.id);
			j.finishNow();
			await new Promise((r) => setTimeout(r, 8));
		}
		assert.equal(runningJobs(owner).length, 1);
		assert.equal(getJob(owner, live.id)?.status, "running");
		const remaining = listJobs(owner).filter((j) => j.status !== "running").map((j) => j.id);
		assert.equal(remaining.length, 3, "已终结作业应收敛到 maxFinished=3");
		assert.ok(!remaining.includes(ids[0]) && !remaining.includes(ids[1]), "最早结束的作业应先被淘汰");
		assert.ok(remaining.includes(ids[4]), "最新结束的作业应保留供查询");
		assert.equal(tailOf(ids[4]), "out-4");
		const pruned = pruneFinishedJobs(Date.now() + 120_000);
		assert.equal(pruned, 3, "超 TTL 的终结作业应被清理");
		assert.equal(getJob(owner, live.id)?.status, "running", "running 作业绝不能被 TTL 淘汰");
	} finally {
		resetJobs();
		Object.assign(bgLimits, saved);
	}
});

test("rows.ts lastCardSync：只存 SHA-256 短哈希且上限 500", () => {
	_resetCardSync();
	const huge = "超长任务结果正文".repeat(5000);
	const base = (id: string, result: string | null): TaskRow => ({
		id, agent_id: "a1", title: id, instructions: "", status: "done", session_file: null,
		result, error: null, created_at: 1, started_at: 1, finished_at: 2, conversation_id: null, routine_run_id: null,
	});
	for (let i = 0; i < 560; i++) syncTaskCard(base(`task-bound-${i}`, `${huge}-${i}`));
	const snap = _cardSyncSnapshot();
	assert.equal(snap.size, 500, "lastCardSync 应有界 <= 500");
	assert.ok(!snap.has("task-bound-0"), "最旧条目应被淘汰");
	assert.ok(snap.has("task-bound-559"), "最新条目应保留");
	for (const hash of snap.values()) {
		assert.match(hash, /^[a-f0-9]{64}$/, "仅存 SHA-256 hex 摘要，不存大文本原文");
	}
	_resetCardSync();
});

test("messages.ts roomOfConv：上限 2000 且 forgetRoomConversation 可精准清理", () => {
	db.exec("BEGIN");
	try {
		for (let i = 0; i < 2050; i++) {
			db.prepare("INSERT OR REPLACE INTO work_exec_conversations(work_item_id, room_id, conversation_id, agent_id, created_at) VALUES(?,?,?,?,1)")
				.run(`wi-bound-${i}`, `r-bound-${i % 10}`, `conv-bound-${i}`, "a-bound");
		}
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
	for (let i = 0; i < 2050; i++) assert.equal(roomOfConversation(`conv-bound-${i}`), `r-bound-${i % 10}`);
	assert.ok(_roomOfConvSize() <= 2000, `roomOfConv 应 <= 2000，当前 ${_roomOfConvSize()}`);
	const before = _roomOfConvSize();
	forgetRoomConversation("conv-bound-2049");
	assert.equal(_roomOfConvSize(), before - 1);
});

test("agent-runtime 销毁路径清理 unsub、nativeSessionContext、compactionSelection 与 pendingUpdates", async () => {
	await initModels(memoryCredentialStore());
	if (!models.getModel("mock", "echo")) await registerMockProvider(models);
	const agentId = "bound-dispose-agent";
	db.prepare("INSERT OR REPLACE INTO agents(id,name,avatar,color,created_at,model_provider,model_id) VALUES(?,?,?, ?,0,'mock','echo')").run(agentId, "清理测试", "A", "#000");
	const conv1 = createConversation(agentId, "c1", { makeCurrent: false }).id;
	const conv2 = createConversation(agentId, "c2", { makeCurrent: false }).id;
	const rt1 = runtime(agentId, conv1);
	const s1 = await rt1.ensure();
	assert.ok(s1);
	assert.ok(getNativeSessionContext(s1.sessionId), "会话存活时应有 nativeSessionContext");
	pendingUpdates.set(conv1, "sg-1");
	await disposeConversationRuntime(conv1);
	assert.equal(rt1.session, null);
	assert.equal(pendingUpdates.has(conv1), false);
	assert.equal(getNativeSessionContext(s1.sessionId), undefined, "释放对话时必须清理 nativeSessionContext");

	const rt2 = runtime(agentId, conv2);
	const s2 = await rt2.ensure();
	assert.ok(s2);
	const sig = compactionSelectionSignal(agentId, false);
	assert.equal(sig.aborted, false);
	assert.ok(_compactionSelectionKeys().includes(`agent:${agentId}`));
	pendingUpdates.set(conv2, "sg-2");
	await disposeRuntime(agentId);
	assert.equal(rt2.session, null);
	assert.equal(sig.aborted, true, "删除助理时应释放并中止 compactionSelection");
	assert.equal(_compactionSelectionKeys().includes(`agent:${agentId}`), false);
	assert.equal(pendingUpdates.has(conv2), false);
	assert.equal(getNativeSessionContext(s2.sessionId), undefined);
});

test("rooms 删群与 clearBg：彻底清理 collab / queue / roundAllow 状态", async () => {
	const a = "room-bound-agent";
	db.prepare("INSERT OR REPLACE INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(a, "群清理", "R", "#123", now());
	const room = createRoom({ name: "临时群", memberIds: [a], managerId: a });
	setBg(room.id, { turnId: "t1", agentId: a, conversationId: "c-bg", reason: "assign" });
	clearBg(room.id, a, "t1");
	assert.equal(_roomQueueStats().bgTurns, 0, "清空最后一个后台回合后应删除空内层 Map");
	setBg(room.id, { turnId: "t2", agentId: a, conversationId: "c-bg", reason: "assign" });
	setTidying(room.id, a, true);
	wakeManager(room.id, "测试唤醒");
	assert.equal(_roomCollabHas(room.id), true);
	await deleteRoom(room.id);
	assert.equal(_roomCollabHas(room.id), false, "删群后 collab 所有 Map 必须清理");
	assert.equal(_roomQueueStats().bgTurns, 0);
	assert.equal(_roomQueueStats().tidying, 0);
});

test("desktop tickets / proactive advanceEpoch / work-items roundAllow / downloads / pet 均保持有界与释放", async () => {
	for (let i = 0; i < 300; i++) issueTicket(`agent-tk-${i}`);
	assert.ok(_desktopTicketCount() <= 256, `desktop tickets 应 <= 256，当前 ${_desktopTicketCount()}`);
	desktopPause.set("agent-pause-del", true);
	assert.equal(desktopPause.isPaused("agent-pause-del"), true);
	assert.equal(desktopPause.version("agent-pause-del"), 1);
	await forgetAgentComputer("agent-pause-del");
	assert.equal(desktopPause.isPaused("agent-pause-del"), false);
	assert.equal(desktopPause.version("agent-pause-del"), 0);

	const paAgent = "pa-bound-agent";
	db.prepare("INSERT OR REPLACE INTO agents(id,name,avatar,color,created_at) VALUES(?,?,?,?,?)").run(paAgent, "推进边界", "P", "#333", now());
	db.exec("BEGIN");
	for (let i = 0; i < 2050; i++) {
		db.prepare("INSERT OR REPLACE INTO conversations(id,agent_id,title,created_at,updated_at) VALUES(?,?,?,1,1)").run(`pa-conv-${i}`, paAgent, `c${i}`);
	}
	db.exec("COMMIT");
	for (let i = 0; i < 2050; i++) cancelAdvances(paAgent, `pa-conv-${i}`);
	assert.ok(_advanceEpochSize() <= 2000, `advanceEpoch 应 <= 2000，当前 ${_advanceEpochSize()}`);

	db.exec("BEGIN");
	try {
		for (let i = 0; i < 530; i++) {
			db.prepare("INSERT OR REPLACE INTO work_items(id,room_id,title,requirement,done_criteria,owner_agent_id,status,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',1,'user',1,1)")
				.run(`wi-ra-${i}`, `ra-room-${i}`, "测试项", "", "", paAgent);
		}
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
	for (let i = 0; i < 530; i++) {
		const rid = `ra-room-${i}`;
		buildWorkCorrectionContext(rid, {
			matches: [{ id: `wi-ra-${i}`, title: "测试项", status: "active", statusLabel: "进行中", ownerName: "推进边界" }],
			ambiguous: false, byQuote: false,
		}, "改一下这个", `msg-${i}`);
	}
	assert.ok(_roundAllowSize() <= 500, `roundAllow 应 <= 500，当前 ${_roundAllowSize()}`);
	const beforeRa = _roundAllowSize();
	clearRoomRoundAllow("ra-room-529");
	assert.equal(_roundAllowSize(), beforeRa - 1);

	registerDownload({ id: "dl-bound-test", name: "测试下载", group: "测试", installed: () => false });
	notifyDownload("dl-bound-test", false);
	notifyDownload("dl-bound-test", false); // 第二次进入 500ms 节流并创建 timer
	assert.ok(_downloadTrackingSize().timers >= 1);
	unregisterDownload("dl-bound-test");
	assert.equal(_downloadTrackingSize().timers, 0, "unregisterDownload 应清理节流定时器");

	const t0 = Date.now() + 10_000;
	for (let i = 0; i < 50; i++) _markFinished(`old-pet-${i}`, t0);
	_markFinished("fresh-pet", t0 + 10_000);
	assert.equal(_finishedAtSize(), 1, "pet finishedAt 写入时应淘汰过期条目");
});
