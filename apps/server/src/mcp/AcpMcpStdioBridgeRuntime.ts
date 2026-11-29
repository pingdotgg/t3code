// @effect-diagnostics extendsNativeError:off
import {
  abortable,
  discardResponseBodyAsync,
  responsePayloadsAsync,
} from "@t3tools/shared/mcpResponsePayloadsRuntime";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

export class AcpMcpBridgeError extends Error {
  readonly _tag = "AcpMcpBridgeError";
  readonly rpcError: { readonly code: number; readonly message: string } | undefined;

  constructor(options: {
    readonly message: string;
    readonly cause?: unknown;
    readonly rpcError?: { readonly code: number; readonly message: string };
  }) {
    super(options.message, options);
    this.rpcError = options.rpcError;
  }
}

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface AcpMcpStdioBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode | undefined;
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): unknown };
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface McpToolSessionOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly clientName: string;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null ? (value as JsonRpcEnvelope) : null;
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

async function fetchResponse(
  options: Pick<McpToolSessionOptions, "endpoint" | "fetchImplementation">,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const pending = (options.fetchImplementation ?? fetch)(options.endpoint, init);
  // Injected transports may ignore abort. Still settle the caller and close any late body.
  void pending.then(
    (response) => {
      if (signal?.aborted) void discardResponseBodyAsync(response);
    },
    () => undefined,
  );
  return abortable(pending, signal);
}

export function makeMcpToolSession(options: McpToolSessionOptions) {
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;
  const headers = () => ({
    accept: "application/json, text/event-stream",
    authorization: options.authorization,
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });
  const send = async (message: unknown, signal?: AbortSignal): Promise<ReadonlyArray<unknown>> => {
    const response = await fetchResponse(
      options,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers() },
        body: JSON.stringify(message),
        ...(signal === undefined ? {} : { signal }),
      },
      signal,
    );
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      await discardResponseBodyAsync(response);
      throw new AcpMcpBridgeError({
        message: `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
      });
    }
    const payloads: Array<unknown> = [];
    for await (const payload of responsePayloadsAsync(response, signal)) {
      for (const entry of Array.isArray(payload) ? payload : [payload]) {
        protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
        const envelope = asEnvelope(entry);
        if (envelope?.id !== undefined && typeof envelope.method === "string") {
          await send(
            envelope.method === "ping"
              ? { jsonrpc: "2.0", id: envelope.id, result: {} }
              : {
                  jsonrpc: "2.0",
                  id: envelope.id,
                  error: { code: -32601, message: "Method not found" },
                },
            signal,
          );
        } else payloads.push(entry);
      }
    }
    return payloads;
  };
  const request = async (method: string, params: unknown, signal?: AbortSignal) => {
    const id = `t3-cli-${nextId++}`;
    const responses = await send({ jsonrpc: "2.0", id, method, params }, signal);
    const envelope = asEnvelope(responses.find((entry) => asEnvelope(entry)?.id === id));
    if (envelope === null || envelope.error !== undefined) {
      const error = envelope?.error;
      const rpcError =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "number" &&
        "message" in error &&
        typeof error.message === "string"
          ? { code: error.code, message: error.message }
          : undefined;
      throw new AcpMcpBridgeError({
        message: `T3 Code MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
        ...(rpcError === undefined ? {} : { rpcError }),
      });
    }
    return envelope.result;
  };
  return {
    async initialize(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: options.clientName, version: "0.0.0" },
        },
        signal,
      );
      await send({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
    },
    call: (tool: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal) =>
      request("tools/call", { name: tool, arguments: args }, signal),
    async close() {
      if (sessionId === null) return;
      try {
        await discardResponseBodyAsync(
          await fetchResponse(options, { method: "DELETE", headers: headers() }),
        );
      } catch {
        /* Session cleanup is best effort. */
      }
    },
  };
}

async function* inputLines(input: NodeJS.ReadableStream, signal?: AbortSignal) {
  const decoder = new TextDecoder();
  const iterator = input[Symbol.asyncIterator]();
  let text = "";
  let skipLF = false;
  const abort = () => {
    if ("destroy" in input && typeof input.destroy === "function") input.destroy();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await abortable(iterator.next(), signal);
      const chunk = done
        ? decoder.decode()
        : decoder.decode(typeof value === "string" ? Buffer.from(value) : value, { stream: true });
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const char = chunk[i];
        if (skipLF) {
          skipLF = false;
          if (char === "\n") {
            start = i + 1;
            continue;
          }
        }
        if (char === "\r" || char === "\n") {
          yield text + chunk.slice(start, i);
          text = "";
          start = i + 1;
          skipLF = char === "\r";
        }
      }
      text += chunk.slice(start);
      if (done) {
        if (text.length > 0) yield text;
        return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    if (signal?.aborted) {
      abort();
      void iterator.return?.().catch(() => undefined);
    }
  }
}

export async function runAcpMcpStdioBridgeAsync(
  options: AcpMcpStdioBridgeOptions,
  signal?: AbortSignal,
): Promise<void> {
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  const running = new Set<Promise<void>>();
  const write = (message: unknown) => {
    options.output.write(`${JSON.stringify(message)}\n`);
  };
  const respondWithError = (id: unknown, message: string, code = -32603) =>
    write({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  const forward = async (line: string, envelope: JsonRpcEnvelope) => {
    const requestSignal = signal === undefined ? undefined : AbortSignal.any([signal]);
    try {
      const response = await fetchResponse(
        options,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: options.authorization,
            ...(options.toolExposure === undefined
              ? {}
              : { [MCP_TOOL_EXPOSURE_HEADER]: options.toolExposure }),
            ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
            ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
          },
          body: line,
          ...(requestSignal === undefined ? {} : { signal: requestSignal }),
        },
        requestSignal,
      );
      sessionId = response.headers.get("mcp-session-id") ?? sessionId;
      if (!response.ok) {
        await discardResponseBodyAsync(response);
        if (envelope.id !== undefined)
          respondWithError(
            envelope.id,
            `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
          );
        return;
      }
      for await (const payload of responsePayloadsAsync(response, requestSignal)) {
        for (const entry of Array.isArray(payload) ? payload : [payload]) {
          protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
          write(entry);
        }
      }
    } catch (error) {
      if (!signal?.aborted && envelope.id !== undefined)
        respondWithError(
          envelope.id,
          `T3 Code MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
  };
  const launch = (task: Promise<void>) => {
    running.add(task);
    void task.then(
      () => running.delete(task),
      () => running.delete(task),
    );
    return task;
  };
  // Server replies bypass initialization, whose SSE stream may be awaiting that reply.
  let handshake = Promise.resolve();
  try {
    for await (const line of inputLines(options.input, signal)) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        respondWithError(null, "Parse error", -32700);
        continue;
      }
      const envelope = asEnvelope(parsed);
      if (envelope === null) continue;
      if (envelope.id !== undefined && ("result" in envelope || "error" in envelope)) {
        launch(forward(line, envelope));
      } else {
        const task = launch(handshake.then(() => forward(line, envelope)));
        if (envelope.method === "initialize" || envelope.method === "notifications/initialized")
          handshake = task;
      }
    }
  } catch {
    /* Input failures still drain requests already accepted. */
  }
  await Promise.allSettled(running);
}

async function readStdin(): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Avoid heavy imports on the ACP first-message path. */
export async function runAcpMcpCliFastPath(
  command: "acp-mcp-bridge" | "acp-mcp-call",
  args: ReadonlyArray<string>,
): Promise<void> {
  const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
  const authorization = process.env.T3_ACP_MCP_AUTHORIZATION;
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(`${command} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "acp-mcp-bridge") {
    const toolExposure = parseMcpToolExposureMode(process.env.T3_ACP_MCP_TOOL_EXPOSURE);
    await runAcpMcpStdioBridgeAsync({
      endpoint,
      authorization,
      ...(toolExposure === undefined ? {} : { toolExposure }),
      input: process.stdin,
      output: process.stdout,
    });
    return;
  }
  const [tool, argumentsArg] = args;
  if (tool === undefined || argumentsArg === undefined) {
    process.stderr.write(
      "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.\n",
    );
    process.exitCode = 2;
    return;
  }
  // Windows PowerShell 5.1 strips the quotes from JSON passed as an argument; stdin keeps them.
  const argumentsJson = argumentsArg === "-" ? await readStdin() : argumentsArg;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
    process.exitCode = 2;
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
    process.exitCode = 2;
    return;
  }
  const session = makeMcpToolSession({ endpoint, authorization, clientName: "t3-code-acp-cli" });
  let result: unknown;
  try {
    await session.initialize();
    result = await session.call(tool, parsed as Record<string, unknown>);
  } finally {
    await session.close();
  }
  // Terminal callers see both fields, unlike native MCP clients that choose one.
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
}
