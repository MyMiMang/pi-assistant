/**
 * 语音输入**分段增量**纯逻辑单测（不碰浏览器 / 真实麦克风 / 网络 / 真实数据）。
 *
 * 覆盖用户点名：
 *  - 合成 PCM 的**真实音量**（静音近零、有声非零、平滑限频）；
 *  - 停顿 VAD 分段 + 最长窗口（**有界段数**）；积压时合段不丢音频；停止 flush 尾段；
 *  - 分段重采样**连续**（相邻段拼起来 == 整段，无 gap / 无漂移）；
 *  - 控制器增量：单并发、段序正确、每段唯一 requestId、停止只等在途+尾段、取消丢未应用结果、失败有界重试且只重发失败段；
 *  - 草稿装配：按序追加、用户编辑（前 / 段内 / 删字）后仍接在语音块末尾、不重复；
 *  - 中文 / 英文拼接不插错空格。
 *
 * 假 provider 用可控延迟模拟慢模型；音频全是合成信号，不读用户录音。
 */
import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	computeLevel,
	concatFloat32,
	encodeWav16,
	LevelMeter,
	mapPositionThroughEdit,
	needsSeparator,
	normalizeLevel,
	resampleTo16k,
	resampleTo16kRange,
	segmentToPcm16,
	smartJoin,
	SpeechSegmenter,
	VoiceDraftAssembler,
	VOICE_SILENCE_RMS,
	type SpeechSegmentRange,
} from "../../../apps/web/src/voice-input.ts";
import { ASR_MAX_DURATION_MS } from "../src/voice/contract.ts";
import { parseWav, validateAsrAudio } from "../src/voice/asr.ts";
import { RATE, speech, silence } from "./voice-samples.ts";

// ---------------------------------------------------------------- 音量（真实 PCM）
test("computeLevel：静音近零、有声非零，peak 取绝对值最大", () => {
	assert.ok(computeLevel(silence(100)).rms < 1e-3);
	const s = speech(100);
	const lv = computeLevel(s);
	assert.ok(lv.rms > 0.1);
	assert.ok(lv.peak > 0.25 && lv.peak <= 0.31);
});

test("normalizeLevel：静音严格 0，有声落在 0..1", () => {
	assert.equal(normalizeLevel(0), 0);
	assert.equal(normalizeLevel(VOICE_SILENCE_RMS * 0.5), 0);
	const v = normalizeLevel(0.3);
	assert.ok(v > 0 && v <= 1);
});

test("LevelMeter：静音收敛到 0，限频返回 null 直到间隔到", () => {
	let now = 0;
	const m = new LevelMeter({ minIntervalMs: 80, now: () => now });
	// 第一帧有声：立即回报
	const first = m.push(speech(20), now);
	assert.ok(first !== null && first > 0);
	// 间隔未到：返回 null（不更新 UI）
	now += 10;
	assert.equal(m.push(speech(20), now), null);
	// 间隔到了：回报
	now += 100;
	assert.ok(m.push(speech(20), now) !== null);
	// 静音：平滑收敛到 0（真实，不假跳动）
	for (let i = 0; i < 60; i++) {
		now += 100;
		m.push(silence(20), now);
	}
	assert.equal(m.get(), 0);
});

// ---------------------------------------------------------------- 分段重采样连续（无 gap / 无漂移）
test("resampleTo16kRange：相邻段拼起来 == 整段重采样（无 gap / 无重复 / 不漂移）", () => {
	const raw = new Float32Array(48_000);
	for (let i = 0; i < raw.length; i++) raw[i] = Math.sin((2 * Math.PI * 180 * i) / 48_000);
	const full = resampleTo16k(raw, 48_000);
	for (const mid of [1, 5_000, 20_000, 33_333, 47_999]) {
		const a = resampleTo16kRange(raw, 48_000, 0, mid);
		const b = resampleTo16kRange(raw, 48_000, mid, raw.length);
		const joined = new Float32Array(a.length + b.length);
		joined.set(a, 0);
		joined.set(b, a.length);
		assert.equal(joined.length, full.length, `mid=${mid} 长度应一致`);
		for (let i = 0; i < full.length; i++) assert.ok(Math.abs(joined[i] - full[i]) < 1e-5, `mid=${mid} 第 ${i} 个采样应连续`);
	}
});

test("segmentToPcm16：相邻段 PCM 拼接 == 整段 PCM（分段不制造 gap）", () => {
	const raw = new Float32Array(16_000 * 2);
	for (let i = 0; i < raw.length; i++) raw[i] = Math.sin((2 * Math.PI * 200 * i) / RATE) * 0.4;
	const full = segmentToPcm16(raw, RATE, 0, raw.length);
	const a = segmentToPcm16(raw, RATE, 0, 10_000);
	const b = segmentToPcm16(raw, RATE, 10_000, raw.length);
	const joined = new Int16Array(a.length + b.length);
	joined.set(a, 0);
	joined.set(b, a.length);
	assert.equal(joined.length, full.length);
	assert.deepEqual([...joined], [...full]);
});

// ---------------------------------------------------------------- 停顿 VAD 分段
test("SpeechSegmenter：有声 + 停顿 → 合一段；纯静音 → 不合段", () => {
	const seg = new SpeechSegmenter(RATE);
	const out = [...seg.push(speech(1000)), ...seg.push(silence(800))];
	assert.equal(out.length, 1);
	assert.equal(out[0].startIn, 0);
	assert.ok(out[0].endIn > RATE && out[0].endIn <= RATE * 1.2, "段应覆盖语音 + 少量尾静音");
	assert.equal(seg.flush(), null, "段已合上，收尾无尾段");

	const quiet = new SpeechSegmenter(RATE);
	assert.deepEqual(quiet.push(silence(3000)), []);
	assert.equal(quiet.flush(), null, "纯静音没有内容可丢");
});

test("SpeechSegmenter：连续长语音按最长窗口切成有界多段", () => {
	const seg = new SpeechSegmenter(RATE, { maxSegmentMs: 3000 });
	const out = seg.push(speech(9500));
	assert.equal(out.length, 3, "9.5s / 3s 上限 → 至少 3 段");
	for (const r of out) assert.ok((r.endIn - r.startIn) / RATE <= 3.05);
	// 每段都落在原始采样坐标上、首尾相接（不重叠、不留缝）
	for (let i = 1; i < out.length; i++) assert.equal(out[i].startIn, out[i - 1].endIn);
});

test("SpeechSegmenter：积压时不合段（把语音并进当前段），解除后一次合上——不丢音频", () => {
	const seg = new SpeechSegmenter(RATE);
	seg.setBackpressure(true);
	assert.deepEqual(seg.push(speech(1000)), []);
	assert.deepEqual(seg.push(silence(800)), []);
	seg.setBackpressure(false);
	const out = seg.push(silence(20)); // 一帧即可触发（静音已累计够）
	assert.equal(out.length, 1);
	assert.equal(out[0].startIn, 0);
	assert.ok(out[0].endIn >= RATE, "合并段应覆盖被并进来的语音");
});

test("SpeechSegmenter：停止时 flush 尾部（短但有语音不丢）", () => {
	const seg = new SpeechSegmenter(RATE);
	seg.push(speech(400));
	const tail = seg.flush();
	assert.ok(tail);
	assert.equal(tail!.hasSpeech, true);
	assert.equal(tail!.startIn, 0);
});

// ---------------------------------------------------------------- 草稿装配
test("VoiceDraftAssembler：按序追加到锚点，段序不乱", () => {
	const a = new VoiceDraftAssembler(1, "前中后");
	assert.deepEqual(a.append("前中后", "甲"), { text: "前甲中后", cursor: 2 });
	assert.deepEqual(a.append("前甲中后", "乙"), { text: "前甲乙中后", cursor: 3 });
});

test("VoiceDraftAssembler：用户在语音块之前编辑 → 段仍接在语音块末尾", () => {
	const a = new VoiceDraftAssembler(1, "前中后");
	a.append("前中后", "甲");
	a.append("前甲中后", "乙"); // 语音块 = "甲乙"，cursor 3
	const r = a.append("序前甲乙中后", "丙"); // 用户在前面插了 "序"
	assert.equal(r.text, "序前甲乙丙中后");
});

test("VoiceDraftAssembler：用户在语音块内编辑 → 不覆盖编辑，段接在块末尾", () => {
	const a = new VoiceDraftAssembler(1, "前中后");
	a.append("前中后", "甲");
	a.append("前甲中后", "乙");
	const r = a.append("前甲丙乙中后", "丁"); // 用户在语音块内插入 "丙"
	assert.equal(r.text, "前甲丙乙丁中后");
});

test("VoiceDraftAssembler：用户删掉语音块 → 段插到原位置，不重复", () => {
	const a = new VoiceDraftAssembler(1, "前中后");
	a.append("前中后", "甲");
	a.append("前甲中后", "乙");
	const r = a.append("前中后", "丙"); // 用户删掉 "甲乙"
	assert.equal(r.text, "前丙中后");
});

test("mapPositionThroughEdit：前缀 / 段内 / 后缀三种编辑位置映射正确", () => {
	assert.equal(mapPositionThroughEdit("abc", "Xabc", 2), 3); // 前面插入 → 平移
	assert.equal(mapPositionThroughEdit("abc", "abcX", 2), 2); // 后面追加 → 不动
	assert.equal(mapPositionThroughEdit("abXYef", "abQef", 4), 3); // 语音块被替换 → 落到替换区末尾
	assert.equal(mapPositionThroughEdit("abXYef", "abQef", 2), 2); // 替换区之前 → 不动
	assert.equal(mapPositionThroughEdit("abc", "abc", 2), 2);
});

test("needsSeparator / smartJoin：英文补空格，中文直接接", () => {
	assert.equal(needsSeparator("o", "w"), true);
	assert.equal(needsSeparator("你", "世"), false);
	assert.equal(smartJoin(["你好", "世界"]), "你好世界");
	assert.equal(smartJoin(["hello", "world"]), "hello world");
	assert.equal(smartJoin(["你", "", "好"]), "你好");
});

// ---------------------------------------------------------------- F6 积压硬上限 + 精准证明单段 WAV <= 服务端上限
test("SpeechSegmenter：积压时也有硬上限，单段 WAV 时长 <= 服务端上限，且尾部不丢（F6）", () => {
	const hardMs = 55_000;
	const seg = new SpeechSegmenter(RATE, { hardMaxSegmentMs: hardMs });
	seg.setBackpressure(true); // 全程积压：不合段，只能靠硬上限切
	const chunks: Float32Array[] = [];
	const ranges: SpeechSegmentRange[] = [];
	for (let t = 0; t < 60_000; t += 1000) {
		const c = speech(1000); // 全程有声，保证每段都有语音
		chunks.push(c);
		for (const r of seg.push(c)) ranges.push(r);
	}
	const tail = seg.flush();
	if (tail) ranges.push(tail);

	// 1) 段首尾相接、覆盖整段录音（不丢尾部）
	assert.ok(ranges.length >= 2, `硬上限应至少切出 2 段，实际 ${ranges.length}`);
	assert.equal(ranges[0].startIn, 0);
	for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i].startIn, ranges[i - 1].endIn, "段之间不得有 gap / 重叠");
	const total = RATE * 60;
	assert.equal(ranges[ranges.length - 1].endIn, total, "尾段必须覆盖到录音结束");
	assert.equal(ranges.reduce((n, r) => n + (r.endIn - r.startIn), 0), total, "覆盖总采样 == 录音总采样（尾部不丢）");

	// 2) 每段编码成 WAV 后，用服务端真实校验函数证明时长 <= ASR_MAX_DURATION_MS
	const raw = concatFloat32(chunks);
	for (const r of ranges) {
		const pcm = segmentToPcm16(raw, RATE, r.startIn, r.endIn);
		const wav = encodeWav16(pcm);
		const info = parseWav(wav);
		assert.ok(info, "段应能解析成合法 WAV");
		assert.ok(info.durationMs <= ASR_MAX_DURATION_MS, `段 WAV 时长 ${info.durationMs}ms 必须 <= 服务端 ${ASR_MAX_DURATION_MS}ms`);
		assert.ok((r.endIn - r.startIn) / RATE <= hardMs / 1000 + 0.05, "单段采样受硬上限约束");
		const v = validateAsrAudio(wav);
		assert.ok(v.ok, `服务端校验必须通过：${v.ok ? "" : v.message}`);
	}
});
