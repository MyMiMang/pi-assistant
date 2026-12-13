/**
 * 帮手单活动查看器的轻量状态缓存（仅内存、有界 LRU，不落 localStorage）：
 * - 按「目标电脑 + 目标代次 + subagentId」分桶保留草稿文字与滚动位置；
 * - 切走帮手或返回主会话时卸载旧 SubagentChat DOM 与定时器，切回时恢复草稿与阅读位置；
 * - 切换远端电脑（pia-target-reset）时立即清空，防止跨电脑残留。
 */
import { getActivePeerId, getTargetEpoch } from "./api";

export interface SubagentScrollState {
	scrollTop: number;
	stick: boolean;
}

interface Entry {
	text: string;
	scroll: SubagentScrollState | null;
}

const MAX_ENTRIES = 40;
const MAX_SNAPSHOTS = 12;
const cache = new Map<string, Entry>();
const snapshotCache = new Map<string, unknown>();

const bucketKey = (id: string) => `${getActivePeerId() ?? "local"}:${getTargetEpoch()}:${id}`;

function touch(key: string, next: Entry) {
	if (cache.has(key)) cache.delete(key);
	if (!next.text && !next.scroll) return;
	cache.set(key, next);
	while (cache.size > MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
		else break;
	}
}

export function getSubagentDraft(id: string): string {
	return cache.get(bucketKey(id))?.text ?? "";
}

export function setSubagentDraft(id: string, text: string): void {
	const key = bucketKey(id);
	const prev = cache.get(key);
	touch(key, { text, scroll: prev?.scroll ?? null });
}

export function getSubagentScroll(id: string): SubagentScrollState | null {
	return cache.get(bucketKey(id))?.scroll ?? null;
}

export function setSubagentScroll(id: string, scroll: SubagentScrollState): void {
	const key = bucketKey(id);
	const prev = cache.get(key);
	touch(key, { text: prev?.text ?? "", scroll });
}

export function getSubagentSnapshot<T = unknown>(id: string): T | null {
	const key = bucketKey(id);
	if (!snapshotCache.has(key)) return null;
	const value = snapshotCache.get(key) as T;
	snapshotCache.delete(key);
	snapshotCache.set(key, value);
	return value;
}

export function setSubagentSnapshot<T = unknown>(id: string, snapshot: T | null): void {
	const key = bucketKey(id);
	if (snapshotCache.has(key)) snapshotCache.delete(key);
	if (snapshot == null) return;
	snapshotCache.set(key, snapshot);
	while (snapshotCache.size > MAX_SNAPSHOTS) {
		const oldest = snapshotCache.keys().next().value;
		if (oldest !== undefined) snapshotCache.delete(oldest);
		else break;
	}
}

export function clearAllSubagentDrafts(): void {
	cache.clear();
	snapshotCache.clear();
}

export function subagentDraftCacheSize(): number {
	return cache.size;
}

export function subagentSnapshotCacheSize(): number {
	return snapshotCache.size;
}

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", clearAllSubagentDrafts);
}
