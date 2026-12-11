import { useEffect, useState } from "react";
import { fetchBlob, getActivePeerId, getTargetEpoch } from "../api";

interface BlobEntry {
	key: string;
	url?: string;
	promise?: Promise<string>;
	refs: number;
	ac?: AbortController;
	evicted?: boolean;
}

const MAX_CACHED_BLOBS = 64;
const blobCache = new Map<string, BlobEntry>();

function revokeEntry(e: BlobEntry) {
	if (e.url) {
		URL.revokeObjectURL(e.url);
		e.url = undefined;
	}
}

function evictOverflow() {
	if (blobCache.size <= MAX_CACHED_BLOBS) return;
	for (const [k, e] of blobCache) {
		if (blobCache.size <= MAX_CACHED_BLOBS) break;
		if (e.refs > 0) continue;
		blobCache.delete(k);
		revokeEntry(e);
	}
}

export function clearBlobUrlCache() {
	for (const [k, e] of blobCache) {
		blobCache.delete(k);
		e.evicted = true;
		if (e.refs <= 0) {
			e.ac?.abort();
			revokeEntry(e);
		}
	}
}

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", clearBlobUrlCache);
}

export function acquireBlobUrl(path: string): { cached?: string; promise: Promise<string>; release: () => void } {
	const key = `${getActivePeerId() ?? "local"}:${getTargetEpoch()}:${path}`;
	let entry = blobCache.get(key);
	if (entry) {
		// 命中后移到 Map 尾部（LRU）
		blobCache.delete(key);
		blobCache.set(key, entry);
		entry.evicted = false;
		entry.refs++;
	} else {
		const ac = new AbortController();
		const created: BlobEntry = { key, refs: 1, ac };
		created.promise = fetchBlob(path, ac.signal)
			.then((blob) => {
				const url = URL.createObjectURL(blob);
				if (created.evicted || (created.refs <= 0 && !blobCache.has(key))) {
					URL.revokeObjectURL(url);
					throw new DOMException("已取消", "AbortError");
				}
				created.url = url;
				created.ac = undefined;
				evictOverflow();
				return url;
			})
			.catch((err) => {
				if (blobCache.get(key) === created) blobCache.delete(key);
				created.ac = undefined;
				throw err;
			});
		blobCache.set(key, created);
		entry = created;
		evictOverflow();
	}

	let released = false;
	const release = () => {
		if (released || !entry) return;
		released = true;
		entry.refs = Math.max(0, entry.refs - 1);
		if (entry.refs === 0) {
			if (!entry.url) {
				// 若所有使用者在下载未完成前均已卸载：中止网络请求并清理条目
				entry.evicted = true;
				entry.ac?.abort();
				if (blobCache.get(key) === entry) blobCache.delete(key);
			} else if (entry.evicted || !blobCache.has(key)) {
				revokeEntry(entry);
			}
			evictOverflow();
		}
	};

	const promise = entry.url ? Promise.resolve(entry.url) : entry.promise!;
	return { cached: entry.url, promise, release };
}

/** 受保护图片 / 头像共用带取消与安全回收的有界 Blob URL 缓存。 */
export function useCachedBlobUrl(path: string | null | undefined): string | undefined {
	const [url, setUrl] = useState<string | undefined>(() => {
		if (!path) return undefined;
		const key = `${getActivePeerId() ?? "local"}:${getTargetEpoch()}:${path}`;
		return blobCache.get(key)?.url;
	});
	useEffect(() => {
		if (!path) {
			setUrl(undefined);
			return;
		}
		let alive = true;
		const handle = acquireBlobUrl(path);
		setUrl(handle.cached);
		if (!handle.cached) {
			handle.promise.then((u) => { if (alive) setUrl(u); }).catch(() => {});
		}
		return () => {
			alive = false;
			handle.release();
		};
	}, [path]);
	return url;
}

export const blobUrlCacheSizeForTest = () => blobCache.size;
