import { invalidateTargetRequests } from "./api";
import { invalidateStoreRequests, useStore } from "./store";
import { useWorkspace } from "./workspace";
import { emptyWorkspace } from "./workspace-state";
import { clearGlobalThemePreview, useThemeLibrary } from "./themes/live-preview";

/** 切换电脑先失效旧请求，再清空服务端快照；草稿刻意保留在各目标自己的 key 下。 */
export function resetTargetState() {
	invalidateTargetRequests();
	invalidateStoreRequests();
	clearGlobalThemePreview();
	useThemeLibrary.setState({ themes: [], themesDir: "", preview: null });
	useWorkspace.setState({ ...emptyWorkspace(""), entries: {}, notice: "" });
	useStore.setState({
		conn: "connecting", system: null, agents: [], agentFolders: null, agentFoldersError: false,
		current: null, subagent: null, subagentTabs: [], rooms: [], room: null, roomMsgs: {}, roomWindow: {},
		messages: {}, convs: {}, msgState: {}, selKey: "", downloads: {}, tasks: {}, subagentsVersion: 0, pendingDevices: [],
		loginEvents: {}, cloudflareSteps: [], tunnelSteps: [], settings: null, inbox: false, drawer: false, oneAgentEnabled: null,
	});
	if (typeof window !== "undefined") window.dispatchEvent(new Event("pia-target-reset"));
}
