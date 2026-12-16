// Relay JSON-RPC verbatim; schema decoding would reject foreign payloads.
// oxlint-disable effecttsgo/extends-native-error, effecttsgo/global-fetch -- standalone worker speaks raw MCP JSON-RPC over HTTP without the server runtime.

const MCP_PROTOCOL_VERSION = "2025-06-18";
const SSE_EVENT_SEPARATOR = /(?:\r\n|\r(?!\n)|\n){2}/u;
const SEPARATOR_OVERLAP = 3;

class McpCallError extends Error {
  readonly rpcError: { code: number; message: string } | undefined;

  constructor(message: string, rpcError?: { code: number; message: string }) {
    super(message);
    this.rpcError = rpcError;
  }
}

const asEnvelope = (
  value: unknown,
): {
  id?: unknown;
  method?: unknown;
  error?: unknown;
  result?: unknown;
} | null => (typeof value === "object" && value !== null ? (value as never) : null);

const protocolVersionOf = (entry: unknown): string | null => {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
};

const replyToServerRequest = (envelope: { id?: unknown; method?: unknown }): unknown =>
  envelope.method === "ping"
    ? { jsonrpc: "2.0", id: envelope.id, result: {} }
    : {
        jsonrpc: "2.0",
        id: envelope.id,
        error: { code: -32601, message: "Method not found" },
      };

function sseEventData(rawEvent: string): string {
  const lines = rawEvent.split(/\r\n|\r|\n/u);
  const eventType = lines.findLast((line) => line === "event" || line.startsWith("event:"));
  if (eventType !== undefined && !/^event(?:: ?(?:message)?)?$/u.test(eventType)) return "";
  return lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n");
}

async function readResponsePayloads(
  response: Response,
  onPayload: (payload: unknown) => Promise<void>,
): Promise<void> {
  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const body = response.body;
  if (body === null) return;
  const reader = (body as any).getReader();
  const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
  if (mediaType.toLowerCase() !== "text/event-stream") {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const part = await reader.read();
      if (part.done) {
        text += decoder.decode();
        break;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    if (text.trim().length > 0) await onPayload(JSON.parse(text));
    return;
  }

  const decoder = new TextDecoder();
  let eventParts = "";
  let unscanned = "";
  while (true) {
    const part = await reader.read();
    if (part.done) return;
    let text = unscanned + decoder.decode(part.value, { stream: true });
    let separator = SSE_EVENT_SEPARATOR.exec(text);
    while (separator !== null) {
      eventParts += text.slice(0, separator.index);
      const data = sseEventData(eventParts);
      eventParts = "";
      text = text.slice(separator.index + separator[0].length);
      if (data.length > 0) await onPayload(JSON.parse(data));
      separator = SSE_EVENT_SEPARATOR.exec(text);
    }
    const scannedLength = Math.max(0, text.length - SEPARATOR_OVERLAP);
    eventParts += text.slice(0, scannedLength);
    unscanned = text.slice(scannedLength);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function callTool(
  endpoint: string,
  authorization: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;

  const headers = () => ({
    accept: "application/json, text/event-stream",
    authorization,
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const send = async (message: unknown): Promise<ReadonlyArray<unknown>> => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers() },
      body: JSON.stringify(message),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpCallError(`T3 Code MCP endpoint responded with HTTP ${response.status}.`);
    }
    const payloads: Array<unknown> = [];
    await readResponsePayloads(response, async (payload) => {
      protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
      const envelope = asEnvelope(payload);
      if (envelope?.id !== undefined && typeof envelope.method === "string") {
        await send(replyToServerRequest(envelope));
        return;
      }
      payloads.push(payload);
    });
    return payloads;
  };

  const request = async (
    method: string,
    params: unknown,
  ): Promise<NonNullable<ReturnType<typeof asEnvelope>>> => {
    const id = `t3-cli-${nextId++}`;
    const responses = await send({ jsonrpc: "2.0", id, method, params });
    const envelope = asEnvelope(responses.find((entry) => asEnvelope(entry)?.id === id));
    if (envelope === null || envelope.error !== undefined) {
      const errorValue = envelope?.error;
      const rpcError =
        typeof errorValue === "object" &&
        errorValue !== null &&
        "code" in errorValue &&
        typeof errorValue.code === "number" &&
        "message" in errorValue &&
        typeof errorValue.message === "string"
          ? { code: errorValue.code, message: errorValue.message }
          : undefined;
      throw new McpCallError(
        `T3 Code MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
        rpcError,
      );
    }
    return envelope;
  };

  try {
    await request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "t3-code-acp-cli", version: "0.0.0" },
    });
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return (await request("tools/call", { name: tool, arguments: args })).result;
  } finally {
    if (sessionId !== null) {
      try {
        const response = await fetch(endpoint, { method: "DELETE", headers: headers() });
        await response.body?.cancel().catch(() => undefined);
      } catch {
        // Termination is best-effort, matching the scoped CLI session finalizer.
      }
    }
  }
}

const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
const authorization = process.env.T3_ACP_MCP_AUTHORIZATION;
if (endpoint === undefined || authorization === undefined) {
  process.stderr.write("acp-mcp-call requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n");
  process.exitCode = 2;
} else {
  const command = process.argv[2];
  const [tool, argumentsArg] = process.argv.slice(3);
  if (command !== "acp-mcp-call") {
    process.stderr.write("acp-mcp-call-worker requires the acp-mcp-call subcommand.\n");
    process.exitCode = 2;
  } else if (tool === undefined || argumentsArg === undefined) {
    process.stderr.write(
      "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.\n",
    );
    process.exitCode = 2;
  } else {
    const argumentsJson = argumentsArg === "-" ? await readStdin() : argumentsArg;
    let parsed: unknown;
    try {
      parsed = JSON.parse(argumentsJson);
    } catch {
      process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
      process.exitCode = 2;
    }
    if (process.exitCode !== 2) {
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
        process.exitCode = 2;
      } else {
        try {
          let result = await callTool(
            endpoint,
            authorization,
            tool,
            parsed as Record<string, unknown>,
          );
          if (
            typeof result === "object" &&
            result !== null &&
            "structuredContent" in result &&
            result.structuredContent !== undefined &&
            "content" in result &&
            Array.isArray(result.content)
          ) {
            const encoded = JSON.stringify(result.structuredContent);
            result = {
              ...result,
              content: result.content.filter(
                (part: unknown) =>
                  !(
                    typeof part === "object" &&
                    part !== null &&
                    "type" in part &&
                    part.type === "text" &&
                    "text" in part &&
                    part.text === encoded
                  ),
              ),
            };
          }
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } catch (error) {
          const rpcError = error instanceof McpCallError ? error.rpcError : undefined;
          const message = error instanceof Error ? error.message : String(error);
          const missing =
            rpcError?.code === -32602 && rpcError.message === `Tool '${tool}' not found`;
          process.stderr.write(
            missing
              ? `acp-mcp-call: Tool '${tool}' not found. This command reaches only T3 Code's own tools; tools of other MCP servers are not served here.\n`
              : `acp-mcp-call ${tool} failed: ${message.replaceAll(/\s*\n\s*/g, " ")}\n`,
          );
          process.exitCode = 1;
        }
      }
    }
  }
}
