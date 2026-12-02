/** Cua 0.38 / 0.70 共用的固定安全开关；守护进程、MCP 启动器与扩展注册保持一致。 */
export const CUA_DRIVER_ENV = {
	CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
	CUA_TELEMETRY_ENABLED: "0",
	CUA_DRIVER_TELEMETRY: "0", // 保留旧兼容键；上游遥测开关是上面两项。
	CUA_DRIVER_DISABLE_RUN_SCRIPT: "1",
} as const;
