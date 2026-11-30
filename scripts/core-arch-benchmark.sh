#!/usr/bin/env bash
# Offline comparison: run from any directory with Node 24 and installed dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || { echo '需要 Node 24' >&2; exit 1; }
root=$PWD
work=$(mktemp -d)
mkdir -p "$work"/{home,tmp} artifacts/stage4
export HOME="$work/home" TMPDIR="$work/tmp" NODE_OPTIONS=--test-reporter=tap PIA_CORE_ARCH_BENCHMARK=1
log="$root/artifacts/stage4/benchmark-run.log"
(cd packages/server && node --import tsx --test test/{core-arch-benchmark,tool-packs,working-context-session,cli-models-switch-session,idle-reaper,db-backup-and-housekeeping}.test.ts) > "$log" 2>&1
node --input-type=module - "$log" <<'JS' | tee artifacts/stage4/benchmark-summary.txt
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const log = readFileSync(process.argv[2], 'utf8');
const values = key => [...log.matchAll(new RegExp(`^# ${key} (\\{[^\\n]+\\})$`, 'gm'))].map(m => JSON.parse(m[1]));
const one = key => { const rows = values(key); assert.equal(rows.length, 1, key); return rows[0]; };
const reduction = (before, after) => `${((1 - after / before) * 100).toFixed(2)}%`;
const ctx = one('STAGE4_CONTEXT'), mem = one('STAGE4_MEMORY'), approval = one('STAGE4_APPROVAL'), cli = one('STAGE2_AGY');
const tools = values('STAGE4_TOOLS');
assert.equal(tools.length, 2);
console.log('阶段 1–4 隔离复测；同一套夹具的平铺/全展开对照，不是历史提交计时。');
console.log(`静态系统前缀：${ctx.systemBytes} B，${ctx.byteMatchPercent}% 一致；${ctx.dynamicRequests} 次模型请求核对动态项目状态与记忆。`);
console.log(`记忆：${mem.inputRows} 条；噪音拦截 ${mem.noiseExcluded}/${mem.noise}，话题命中 ${mem.topicHits}/${mem.topic}（上限 5），核心画像 ${mem.coreHits}/${mem.core}；${mem.flatChars} → ${mem.contextChars} 字符（−${reduction(mem.flatChars, mem.contextChars)}）。`);
for (const t of tools) console.log(`工具 (${t.role})：全展开 ${t.expanded} → 默认 ${t.defaults}（−${reduction(t.expanded, t.defaults)}）；含 ${t.fixtureDriverTools} 个离线驱动占位，帮手不展开未授权的自动化工具。`);
console.log(`审批：全展开拦截 ${approval.expandedDenials}，按需激活后拦截 ${approval.activatedDenials}，执行 ${approval.executed}。`);
console.log(`工作视图：${ctx.largeTurns} 轮大工具输出，${ctx.originalBytes} → ${ctx.projectedBytes} B（−${reduction(ctx.originalBytes, ctx.projectedBytes)}）；原文 ${ctx.historyMatches}/${ctx.largeTurns} 字节一致。`);
console.log(`假 CLI 切回：原会话复用 ${cli.hot}，${cli.writes} 次写入切回后未增加（零重放），跨渠道回查 ${cli.bytes} B。`);
console.log('阶段 3 生命周期、派单、群整理及持久化回归证据见 benchmark-run.log；不触碰真实 CLI、浏览器、驱动、账户或计费。');
console.log(log.match(/^# (tests|pass|fail|skipped) \d+$/gm).join('\n'));
JS
