/** 渠道额度的安全展示契约；不包含账号标识或凭据。 */
export type ProviderQuotaMode = "active" | "passive" | "unsupported";
export type ProviderQuotaStatus = "ok" | "empty" | "expired" | "unavailable" | "error";
export interface ProviderQuotaWindow {
	id: string;
	label: string;
	remainingFraction: number | null;
	resetTime?: string | null;
	detail?: string;
	current?: boolean;
	disabled?: boolean;
}
export interface ProviderQuotaSnapshot {
	provider: string;
	mode: ProviderQuotaMode;
	status: ProviderQuotaStatus;
	tier?: string | null;
	label?: string | null;
	fetchedAt: number | null;
	cached: boolean;
	stale?: boolean;
	cooldownMs?: number;
	windows: ProviderQuotaWindow[];
	message?: string;
	reason?: string;
}
