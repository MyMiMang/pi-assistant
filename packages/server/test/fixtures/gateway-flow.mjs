// Shared fake protocol scenario; calls still traverse each real adapter and Pi SDK.
export async function gatewayFlow(text, call) {
 if (text.includes("gateway-loop")) {
  for (let i = 0; i < 8; i++) await call("run_pack_tool", { tool: "browser_missing" });
  throw new Error("gateway loop was not stopped");
 }
 if (text.includes("gateway-idle")) return "idle";
 if (text.includes("gateway-cold")) return JSON.stringify(await call("run_pack_tool", { tool: "browser_fixture" }));
 const before = await call("run_pack_tool", { tool: "browser_fixture" });
 const activated = await call("activate_tools", { packs: ["browser"] });
 if (!JSON.stringify(activated).includes("run_pack_tool")) throw new Error("missing gateway directory");
 const results = await Promise.all([
  call("echo", { text: "core" }),
  call("run_pack_tool", { tool: "browser_fixture", arguments: { text: "pack" } }),
  call("run_pack_tool", { tool: "browser_missing", arguments: {} }),
 ]);
 const invalid = await call("run_pack_tool", { tool: "browser_fixture", arguments: [] });
 const allowed = await call("run_pack_tool", { tool: "browser_fixture", arguments: { text: "allowed" } });
 return JSON.stringify({ before, activated, results, invalid, allowed });
}
