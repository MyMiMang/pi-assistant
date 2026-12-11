/** Per-socket ordering: only adjacent deltas with identical identity may coalesce. */
import type { BusEvent } from "./bus.ts";
export interface EventSocket { readyState: number; bufferedAmount: number; send(data: string): void; terminate(): void }
export function createEventSender(socket: EventSocket, delay = 40) {
 let pending: BusEvent | undefined, timer: NodeJS.Timeout | undefined;
 const send = (event: BusEvent) => {
  if (socket.readyState !== 1) return;
  if (socket.bufferedAmount >= 4 * 1024 * 1024) { socket.terminate(); return; }
  socket.send(JSON.stringify(event));
 };
 const flush = () => { clearTimeout(timer); timer = undefined; const event = pending; pending = undefined; if (event) send(event); };
 return {
  push(event: BusEvent) {
   if (event.type !== "message.delta") { flush(); send(event); return; }
   if (pending && (pending.id !== event.id || !!pending.thinking !== !!event.thinking || pending.agentId !== event.agentId)) flush();
   pending = pending ? { ...event, delta: String(pending.delta ?? "") + String(event.delta ?? "") } : { ...event };
   if (Buffer.byteLength(String(pending.delta)) >= 64 * 1024) { flush(); return; }
   timer ??= setTimeout(flush, delay); timer.unref();
  },
  flush,
  close() { clearTimeout(timer); pending = undefined; timer = undefined; },
 };
}
