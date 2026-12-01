export type AgyQuotaPeriod = "5h" | "weekly" | undefined;

/** 上游字段仅用于识别周期，绝不作为展示文案透传。 */
export function agyQuotaPeriod(...fields: unknown[]): AgyQuotaPeriod {
	for (const field of fields) {
		if (typeof field !== "string") continue;
		if (/(?:^|[^a-z0-9])5[\s_-]*(?:hours?|hrs?|h)(?=$|[^a-z0-9])|5\s*小时/i.test(field)) return "5h";
		if (/(?:^|[^a-z0-9])(?:weekly|week|7[\s_-]*(?:days?|d))(?=$|[^a-z0-9])|周额度/i.test(field)) return "weekly";
	}
	return undefined;
}
export function agyQuotaPeriodLabel(period: AgyQuotaPeriod): string {
	return period === "5h" ? "5 小时额度" : period === "weekly" ? "周额度" : "剩余额度";
}
export function agyQuotaPeriodRank(period: AgyQuotaPeriod): number {
	return period === "5h" ? 0 : period === "weekly" ? 1 : 2;
}
