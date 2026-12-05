import { api } from "./api";
/** 审批弹窗与设置列表共用明确的权限请求，不依赖后端的默认值。 */
export const approveDevice = (id: string, owner: boolean) => api(`/api/devices/${encodeURIComponent(id)}/approve`, { method: "POST", json: { owner } });
export const setDeviceOwner = (id: string, owner: boolean) => api(`/api/devices/${encodeURIComponent(id)}/owner`, { method: "POST", json: { owner } });
export const startDevicePair = (preApproved: boolean, owner: boolean) => api("/api/pair/start", { method: "POST", json: { preApproved, owner: preApproved && owner } });
export const devicePlatformLabel = (platform: string) => /iphone|ipad|ios|android|mobile|手机/i.test(platform) ? "手机端" : "桌面端";
