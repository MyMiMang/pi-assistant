import { createRequire } from "node:module";
// Reuse the SDK's locked WASM codec; no native command or external dependency.
export const codec = () => createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("@silvia-odwyer/photon-node") as typeof import("@silvia-odwyer/photon-node");

export const loadImageTools = () => import("@earendil-works/pi-coding-agent");
