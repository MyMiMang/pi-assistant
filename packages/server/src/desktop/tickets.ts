import { randomBytes } from "node:crypto";

const tickets = new Map<string, { agentId: string; screen?: string; exp: number }>();
export const _desktopTicketCount = () => tickets.size;
/** screen：要看哪块屏幕（同一台电脑上的；默认 = 这个助理自己用的屏幕） */
export function issueTicket(agentId: string, screen?: string) {
	const now = Date.now(), t = randomBytes(18).toString("base64url");
	for (const [k, v] of tickets) if (v.exp <= now) tickets.delete(k);
	if (tickets.size >= 256) tickets.delete(tickets.keys().next().value!);
	tickets.set(t, { agentId, screen: screen && /^[A-Za-z0-9_-]{1,64}$/.test(screen) ? screen : undefined, exp: now + 60_000 });
	return t;
}
export function useTicket(t: string | null): { agentId: string; screen?: string } | null {
	if (!t) return null;
	const v = tickets.get(t); tickets.delete(t);
	return v && v.exp > Date.now() ? { agentId: v.agentId, screen: v.screen } : null;
}
