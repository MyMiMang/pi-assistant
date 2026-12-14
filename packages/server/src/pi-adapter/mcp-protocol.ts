/** MCP 协议类型和常量的转出：cli-agents/tool-bridge 要用，边界规定 Pi 系依赖只经 pi-adapter。 */
export {
	McpClient, StdioTransport, StreamableHttpTransport,
	JSON_RPC_ERROR_CODES,
	LATEST_PROTOCOL_VERSION,
	SUPPORTED_PROTOCOL_VERSIONS,
	type CallToolResult,
	type JsonRpcId,
	type JsonRpcResponse,
	type Tool,
} from "@earendil-works/pi-mcp";
