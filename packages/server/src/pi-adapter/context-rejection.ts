/** Local send rejection is control data; translated error text is only presentation. */
import type { AssistantMessage } from "@earendil-works/pi-ai";
export class ContextRejection extends Error {
 constructor(message: string, readonly recoverable: boolean) { super(message); }
}
const rejections = new WeakMap<AssistantMessage, ContextRejection>();
export function recordContextRejection(message: AssistantMessage, error: unknown) {
 if (error instanceof ContextRejection) rejections.set(message, error);
}
export const contextRejectionOf = (message: AssistantMessage) => rejections.get(message);
