/**
 * 「整理上下文」小弹窗：可选填「希望保留什么」，默认空 = 原行为（直接整理）。
 *
 * 只影响摘要请求（Pi `session.compact(instructions)`），不进主会话 system prompt、
 * 不改变权限 / 安全策略；整理开始后可取消当前操作。
 * 以 hook 形式返回 [弹窗节点, 打开函数]，供对话菜单与上下文圆环共用。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { newClientId } from "../replies";
import { useStore } from "../store";
import type { Message } from "../types";
import { CompactionProgress, shouldSuggestModelSwitch } from "./CompactionProgress";
import { api } from "../api";
import { Button, Modal } from "./ui";

export function useCompactDialog(conversationId: string | null): readonly [ReactNode, (onDone?: () => void) => void, boolean] {
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	const [operation, setOperation] = useState<{ id: string; conversationId: string } | null>(null);
	const active = useRef<typeof operation>(null);
	const convRef = useRef(conversationId);
	convRef.current = conversationId;
	const busy = operation !== null && operation.conversationId === conversationId;
	const reads = useRef<AbortController | null>(null);
	const [lookup, setLookup] = useState<{ id: string; progress?: Message | null; error?: string } | null>(null);
	const currentLookup = operation && lookup?.id === operation.id ? lookup : null;
	useEffect(() => {
		if (!open || !operation) return;
		const controller = new AbortController();
		reads.current = controller;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const current = () => !controller.signal.aborted && active.current === operation;
		const read = async () => {
			try {
				const result = await api<{ progress?: Message | null }>(`/api/conversations/${operation.conversationId}/compact/progress?operationId=${encodeURIComponent(operation.id)}`, {
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
				});
				if (current()) setLookup({ id: operation.id, ...result });
			} catch {
				if (current()) setLookup({ id: operation.id, error: "暂时无法读取整理进度，稍后会重试；也可以暂停整理。" });
			} finally {
				if (current()) timer = setTimeout(read, 1000);
			}
		};
		void read();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [open, operation]);
	const [err, setErr] = useState("");
	const [cancelling, setCancelling] = useState(false);
	const [done, setDone] = useState<(() => void) | null>(null);
	useEffect(() => {
		reads.current?.abort();
		reads.current = null;
		setOpen(false);
		setText("");
		setErr("");
		setLookup(null);
		setDone(null);
		setCancelling(false);
		if (active.current && active.current.conversationId !== conversationId) {
			active.current = null;
			setOperation(null);
		}
	}, [conversationId]);
	const show = (onDone?: () => void) => {
		if (!active.current || active.current.conversationId !== conversationId) {
			setText("");
			setLookup(null);
		}
		setErr("");
		setDone(() => onDone ?? null);
		setOpen(true);
	};
	const close = () => {
		setOpen(false);
	};
	const cancel = async () => {
		if (!busy) return close();
		const current = active.current;
		if (!current || cancelling) return;
		setCancelling(true);
		try {
			await api(`/api/conversations/${current.conversationId}/compact/cancel`, { method: "POST" });
			if (active.current === current) {
				reads.current?.abort();
				setLookup(null);
			}
		} catch (e) {
			if (convRef.current === current.conversationId) setErr(`取消失败：${e instanceof Error ? e.message : String(e)}`);
		} finally {
			setCancelling(false);
		}
	};
	const submit = async (instructions: string) => {
		if (!conversationId || active.current) return;
		const targetConvId = conversationId;
		const current = { conversationId: targetConvId, id: newClientId() };
		active.current = current;
		setOperation(current);
		setErr("");
		try {
			await api(`/api/conversations/${targetConvId}/compact`, { method: "POST", json: { operationId: current.id, ...(instructions ? { instructions } : {}) } });
			if (active.current === current && convRef.current === targetConvId) {
				setOpen(false);
				done?.();
			}
		} catch (e) {
			if (active.current === current && convRef.current === targetConvId) {
				setErr(`整理失败：${e instanceof Error ? e.message : String(e)}`);
			}
		} finally {
			if (active.current === current) {
				reads.current?.abort();
				active.current = null;
				setOperation(null);
			}
		}
	};
	const openModels = () => {
		setOpen(false);
		useStore.getState().set({ settings: "models" });
	};
	const focus = text.trim();
	const node = (
		<Modal open={open} onClose={close} title="整理上下文" testId="compact-dialog">
			<div className="space-y-3 p-5">
				<p className="text-sm text-mut">把较早的消息压缩成摘要，腾出上下文。可以指定这次摘要重点保留什么（只用于这次摘要，不影响助理的安全设置）。</p>
				<textarea
					className="pa-input min-h-[76px] w-full resize-none py-2"
					value={text}
					onChange={(e) => setText(e.target.value)}
					placeholder="希望保留什么？（可不填）例如：保留需求、决策和待办"
					maxLength={2000}
					disabled={busy}
					autoFocus
					data-testid="compact-instructions"
				/>
				{busy && <p className="text-xs text-mut" data-testid="compact-bg-hint">可关闭弹窗，整理会在对话中继续。</p>}
				{currentLookup?.progress && <CompactionProgress m={currentLookup.progress} showCancel={false} onSwitchModel={openModels} />}
				{currentLookup?.error && <p role="status" className="text-sm text-red-500 [overflow-wrap:anywhere]">{currentLookup.error}</p>}
				{err && (
					<div className="space-y-1.5 text-sm text-red-500 [overflow-wrap:anywhere]" data-testid="compact-error">
						<div>{err}</div>
						{shouldSuggestModelSwitch("error", err) && (
							<Button variant="ghost" size="sm" onClick={openModels} data-testid="compact-switch-model">
								切换模型
							</Button>
						)}
					</div>
				)}
				<div className="flex flex-wrap justify-end gap-2">
					<Button variant="ghost" onClick={() => void cancel()} disabled={cancelling} data-testid="compact-cancel">
						{busy ? (cancelling ? "正在暂停…" : "暂停整理") : "取消"}
					</Button>
					<Button variant="outline" disabled={busy || !conversationId} onClick={() => void submit("")} title="不指定重点，按原行为整理" data-testid="compact-direct">
						直接整理
					</Button>
					<Button variant="primary" disabled={busy || !conversationId || !focus} onClick={() => void submit(focus)} data-testid="compact-focus">
						{busy ? "整理中…" : "按重点整理"}
					</Button>
				</div>
			</div>
		</Modal>
	);
	return [node, show, open] as const;
}
