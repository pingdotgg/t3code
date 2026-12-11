const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Restricted connectors accept one standard tool or lifecycle message per POST. */
export function restrictedRequest(
  body: Uint8Array,
  names: readonly string[],
  headers: Readonly<Record<string, string | undefined>>,
) {
  try {
    const msg: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!record(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return undefined;
    const name = record(msg.params) ? msg.params.name : undefined;
    if (headers["mcp-method"] !== undefined && headers["mcp-method"] !== msg.method)
      return undefined;
    if (headers["mcp-name"] !== undefined && headers["mcp-name"] !== name) return undefined;
    switch (msg.method) {
      case "tools/call":
        if (typeof name !== "string" || !names.includes(name)) return undefined;
        break;
      case "tools/list":
        if (typeof msg.id !== "string" && typeof msg.id !== "number") return undefined;
        break;
      case "initialize":
      case "server/discover":
      case "ping":
      case "notifications/initialized":
      case "notifications/cancelled":
        break;
      default:
        return undefined;
    }
    // Send the parsed message, not bytes a different JSON parser might interpret differently.
    return {
      body: new TextEncoder().encode(JSON.stringify(msg)),
      list: msg.method === "tools/list",
      id: msg.id,
    };
  } catch {
    return undefined;
  }
}

export function filteredList(data: string, names: readonly string[], id: unknown) {
  const msg: unknown = JSON.parse(data);
  if (!record(msg) || msg.jsonrpc !== "2.0") throw new Error("Invalid MCP response");
  if (typeof msg.method === "string" && !("id" in msg)) return JSON.stringify(msg);
  if (msg.id !== id) throw new Error("Unexpected MCP response id");
  if (record(msg.error) && !("result" in msg)) return JSON.stringify(msg);
  if (!record(msg.result) || !Array.isArray(msg.result.tools))
    throw new Error("Invalid MCP tools list");
  return JSON.stringify({
    ...msg,
    result: {
      ...msg.result,
      tools: msg.result.tools.filter(
        (tool: unknown) =>
          record(tool) && typeof tool.name === "string" && names.includes(tool.name),
      ),
    },
  });
}
