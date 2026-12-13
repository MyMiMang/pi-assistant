/**
 * 已完成上传的轻量附件草稿：按「目标电脑 + 助理/群 + 对话」分桶（复用 replies.ts 的 replyDraftKey）。
 *
 * 边界：
 * - 仅缓存服务端已落盘的轻量 Attachment 引用（fileId / name / mime / size / workspacePath / direction），
 *   绝不缓存 AbortController、File 或本地 Blob 预览对象。
 * - 同一目标电脑内切对话 / 切助理时保留已完成附件，切回时自动恢复；
 * - 切换远端电脑（pia-target-reset）时清理附件草稿，防止旧电脑 fileId 跨电脑复投。
 */
import { create } from "zustand";
import type { Attachment } from "./types";

export const EMPTY_ATTACHMENT_DRAFTS: Attachment[] = [];

function toLightAttachment(a: Attachment): Attachment {
	return {
		fileId: a.fileId,
		name: a.name,
		mime: a.mime,
		size: a.size,
		...(a.workspacePath ? { workspacePath: a.workspacePath } : {}),
		...(a.direction ? { direction: a.direction } : {}),
	};
}

interface AttachmentDraftsState {
	drafts: Record<string, Attachment[]>;
	set: (key: string, next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void;
	clear: (key: string) => void;
	clearTarget: (peerId?: string | null) => void;
	clearAll: () => void;
}

export const useAttachmentDrafts = create<AttachmentDraftsState>((set) => ({
	drafts: {},
	set: (key, next) =>
		set((s) => {
			const prev = s.drafts[key] ?? EMPTY_ATTACHMENT_DRAFTS;
			const resolved = (typeof next === "function" ? next(prev) : next).map(toLightAttachment);
			if (resolved.length === 0) {
				if (!(key in s.drafts)) return s;
				const { [key]: _, ...rest } = s.drafts;
				return { drafts: rest };
			}
			return { drafts: { ...s.drafts, [key]: resolved } };
		}),
	clear: (key) =>
		set((s) => {
			if (!(key in s.drafts)) return s;
			const { [key]: _, ...rest } = s.drafts;
			return { drafts: rest };
		}),
	clearTarget: (peerId) =>
		set((s) => {
			if (peerId === undefined) return Object.keys(s.drafts).length ? { drafts: {} } : s;
			const prefix = peerId ? `peer:${peerId}:` : null;
			const next: Record<string, Attachment[]> = {};
			let changed = false;
			for (const [k, v] of Object.entries(s.drafts)) {
				const hit = prefix ? k.startsWith(prefix) : !k.startsWith("peer:");
				if (hit) changed = true;
				else next[k] = v;
			}
			return changed ? { drafts: next } : s;
		}),
	clearAll: () => set((s) => (Object.keys(s.drafts).length ? { drafts: {} } : s)),
}));

export const getAttachmentDraft = (key: string): Attachment[] => useAttachmentDrafts.getState().drafts[key] ?? EMPTY_ATTACHMENT_DRAFTS;
export const setAttachmentDraft = (key: string, next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => useAttachmentDrafts.getState().set(key, next);
export const clearAttachmentDraft = (key: string) => useAttachmentDrafts.getState().clear(key);
export const clearAttachmentDraftsForTarget = (peerId?: string | null) => useAttachmentDrafts.getState().clearTarget(peerId);
export const clearAllAttachmentDrafts = () => useAttachmentDrafts.getState().clearAll();

if (typeof window !== "undefined") {
	window.addEventListener("pia-target-reset", () => clearAllAttachmentDrafts());
}
