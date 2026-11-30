export interface AgyQuotaBucket {
	id: string;
	label: string;
	window?: string;
	remainingFraction: number;
	resetTime?: string | null;
	disabled?: boolean;
}

export interface AgyQuotaGroup {
	id: string;
	label: string;
	models: string[];
	remainingFraction: number;
	resetTime?: string | null;
	buckets: AgyQuotaBucket[];
}

export type AgyQuotaErrorCode = "network" | "auth_expired" | "unsupported" | "rate_limited" | "busy" | "cli_not_installed";

export interface AgyAccountQuota {
	status: "ok" | "unavailable" | "expired" | "error";
	tier?: string | null;
	fetchedAt: number;
	cached: boolean;
	stale?: boolean;
	groups: AgyQuotaGroup[];
	errorCode?: AgyQuotaErrorCode;
	errorMessage?: string;
}

export interface AgyQuotaMapResponse {
	/** Account subject, or __default__ for the original Google login. */
	quotas: Record<string, AgyAccountQuota>;
	activeKey: string | null;
	cooldownMs: number;
}
