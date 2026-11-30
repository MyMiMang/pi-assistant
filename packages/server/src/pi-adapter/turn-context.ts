import type { BeforeAgentStartEvent, ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** Providers return small, self-contained sections scoped to the current conversation. */
export type TurnContextProvider = (prompt: string, event: BeforeAgentStartEvent) => string | Promise<string>;

export function turnContextExtension(providers: readonly TurnContextProvider[]): ExtensionFactory {
	return pi => {
		let snapshot: string | undefined;
		let role: "user" | "custom";
		let anchor: { timestamp: number; content: string } | undefined;
		let custom: { type: string; content: string } | undefined;
		const clear = () => { snapshot = undefined; anchor = undefined; custom = undefined; };
		pi.on("before_agent_start", async event => {
			clear();
			role = event.messageType;
			if (event.messageType === "custom") custom = { type: event.message.customType, content: JSON.stringify(event.message.content) };
			const sections = await Promise.allSettled(providers.map(async provide => provide(event.messageType === "user" ? event.prompt : "", event)));
			const blocks = sections.flatMap(section => {
				if (section.status === "fulfilled") return section.value.trim() ? [section.value.trim()] : [];
				console.warn("[turn-context] context provider failed");
				return [];
			});
			if (blocks.length) snapshot = `<turn_context>\n${blocks.join("\n\n")}\n</turn_context>`;
		});
		// The SDK emits the starting messages in order before the first context projection.
		pi.on("message_start", ({ message }) => {
			if (!snapshot || anchor || (message.role !== "user" && message.role !== "custom") || message.role !== role || role === "custom") return;
			anchor = { timestamp: message.timestamp, content: JSON.stringify(message.content) };
		});
		pi.on("context", ({ messages }) => {
			if (!snapshot) return;
			// Pi can restamp a custom trigger when adding it to the live transcript.
			if (custom && !anchor) {
				const trigger = messages.findLast(m => m.role === "custom" && m.customType === custom!.type && JSON.stringify(m.content) === custom!.content);
				if (trigger?.role === "custom") anchor = { timestamp: trigger.timestamp, content: custom.content };
			}
			if (!anchor) return;
			const index = messages.findLastIndex(m => (m.role === "user" || m.role === "custom") && m.role === role && m.timestamp === anchor!.timestamp && JSON.stringify(m.content) === anchor!.content);
			const message = messages[index];
			if (message?.role !== "user" && message?.role !== "custom") return;
			const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
			const projected = messages.slice();
			projected[index] = { ...message, content: [{ type: "text", text: snapshot }, ...content] };
			return { messages: projected };
		});
		// agent_end can precede an SDK retry of the same turn; clear at the final boundary.
		pi.on("agent_settled", clear);
		pi.on("session_shutdown", clear);
	};
}
