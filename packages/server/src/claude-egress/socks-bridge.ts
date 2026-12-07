// 薄兼容层：共享出网桥在 egress/socks-bridge.ts，Claude 侧沿用原有入口名。
export { startBridge, startLoginProxy, fetchThroughBridge, type Bridge } from "../egress/socks-bridge.ts";
