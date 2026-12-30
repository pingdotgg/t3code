// A minimal client for TruSphere's MCP endpoint: stateless streamable HTTP at `{base}/mcp`,
// one JSON-RPC `tools/call` per POST. The reply is JSON or one Server-Sent Events stream.

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown from plain promises; the workflow keeps only its message.
export class McpError extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.code = code;
  }
}

/** The JSON-RPC message for `id` from a reply body, framed as JSON or as SSE `data:` lines. */
export const parseMcpReply = (body: string, contentType: string | null, id: number): Json => {
  const candidates: Array<unknown> = [];
  if (contentType?.includes("text/event-stream") || /^\s*(event|data|id|:)/.test(body)) {
    // Events are separated by a blank line; an event's data is its `data:` lines joined by "\n".
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data.trim() === "") continue;
      try {
        candidates.push(JSON.parse(data));
      } catch {
        // Not a JSON-RPC message; another event may be.
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(body));
    } catch {
      throw new McpError("TruSphere MCP replied with something that is not JSON.");
    }
  }
  const messages = candidates.flatMap((candidate) =>
    Array.isArray(candidate) ? candidate : [candidate],
  );
  const reply = messages.find(
    (message): message is Json =>
      isObject(message) && message["id"] === id && ("result" in message || "error" in message),
  );
  if (reply === undefined) throw new McpError("TruSphere MCP sent no reply to the call.");
  return reply;
};

/** What a tool returned: its structured content, else its first text content read as JSON. */
export const toolResult = (reply: Json): unknown => {
  if (isObject(reply["error"])) {
    const message = typeof reply["error"]["message"] === "string" ? reply["error"]["message"] : "";
    throw new McpError(`TruSphere MCP error: ${message}`.trim());
  }
  const result = isObject(reply["result"]) ? reply["result"] : {};
  const structured = result["structuredContent"];
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const firstText = content.find(
    (part): part is { type: "text"; text: string } =>
      isObject(part) && part["type"] === "text" && typeof part["text"] === "string",
  )?.text;
  let parsed: unknown = structured;
  if (parsed === undefined && firstText !== undefined) {
    try {
      parsed = JSON.parse(firstText);
    } catch {
      parsed = firstText;
    }
  }
  if (result["isError"] === true) {
    const error = isObject(parsed) && isObject(parsed["error"]) ? parsed["error"] : undefined;
    const code = typeof error?.["code"] === "string" ? error["code"] : null;
    const message =
      typeof error?.["message"] === "string"
        ? error["message"]
        : typeof firstText === "string"
          ? firstText
          : "the tool failed";
    throw new McpError(`TruSphere ${message}`.slice(0, 500), code);
  }
  return parsed;
};

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

let nextId = 1;

/** Calls one TruSphere MCP tool as the factory's own API key. */
export const callTool = async (
  input: { readonly base: string; readonly apiKey: string; readonly fetch: Fetch },
  name: string,
  args: Json,
): Promise<unknown> => {
  const id = nextId++;
  const response = await input.fetch(`${input.base.replace(/\/+$/, "")}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.apiKey}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new McpError(`TruSphere MCP answered HTTP ${response.status} to ${name}.`);
  }
  return toolResult(parseMcpReply(body, response.headers.get("content-type"), id));
};
