// Relay JSON-RPC verbatim; schema decoding would reject foreign payloads.
// oxlint-disable effecttsgo/global-json-in-effect
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  discardResponseBody,
  readJsonRpcErrorResponse,
  responsePayloads,
} from "@t3tools/shared/mcpResponsePayloads";

import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

/** ACP mandates stdio MCP support; HTTP/SSE support varies. */

const JsonRpcError = Schema.Struct({ code: Schema.Number, message: Schema.String });

export class AcpMcpBridgeError extends Schema.TaggedError<AcpMcpBridgeError>()(
  "AcpMcpBridgeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /** The JSON-RPC error the server answered with, when it answered. */
    rpcError: Schema.optional(JsonRpcError),
  },
) {}

const decodeRpcError = Schema.decodeUnknownOption(JsonRpcError);

const isAcpMcpBridgeError = Schema.is(AcpMcpBridgeError);

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  isAcpMcpBridgeError(cause)
    ? cause
    : new AcpMcpBridgeError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface JsonRpcEnvelope {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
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

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : null;
}

function isValidJsonRpcId(id: unknown): id is string | number | null {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

function isValidJsonRpcErrorObject(error: unknown): boolean {
  if (typeof error !== "object" || error === null || Array.isArray(error)) return false;
  const { code, message } = error as Record<string, unknown>;
  return typeof code === "number" && Number.isFinite(code) && typeof message === "string";
}

function isValidIncomingEnvelope(envelope: JsonRpcEnvelope): boolean {
  if (envelope.jsonrpc !== "2.0") return false;
  const hasMethod = "method" in envelope;
  const hasResult = "result" in envelope;
  const hasError = "error" in envelope;
  if (hasMethod) {
    if (hasResult || hasError || typeof envelope.method !== "string") return false;
    return envelope.id === undefined || isValidJsonRpcId(envelope.id);
  }
  if (envelope.id === undefined || !isValidJsonRpcId(envelope.id)) return false;
  if (hasResult === hasError) return false;
  return hasResult || isValidJsonRpcErrorObject(envelope.error);
}

function isJsonRpcResponseMessage(value: unknown): boolean {
  const envelope = asEnvelope(value);
  return (
    envelope !== null &&
    envelope.id !== undefined &&
    !("method" in envelope) &&
    ("result" in envelope || "error" in envelope)
  );
}

function isEventStreamResponse(response: Response): boolean {
  const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
  return mediaType.toLowerCase() === "text/event-stream";
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

/** 2026-07-28 requests name their protocol in `_meta` instead of negotiating it with `initialize`. */
function protocolVersionClaimOf(envelope: JsonRpcEnvelope): string | null {
  const params = envelope.params;
  const meta =
    typeof params === "object" && params !== null
      ? (params as { readonly _meta?: unknown })._meta
      : undefined;
  const version =
    typeof meta === "object" && meta !== null
      ? (meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"]
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

const BASE64_HEADER_PREFIX = "=?base64?";
const BASE64_HEADER_SUFFIX = "?=";

// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports#custom-headers-from-tool-parameters
const routingHeaderValue = (value: string) =>
  /^[\x20-\x7e]*$/.test(value) &&
  value.trim() === value &&
  !(value.startsWith(BASE64_HEADER_PREFIX) && value.endsWith(BASE64_HEADER_SUFFIX))
    ? value
    : `${BASE64_HEADER_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${BASE64_HEADER_SUFFIX}`;

/** The 2026-07-28 transport requires `Mcp-Method`, and `Mcp-Name` for named targets. */
function routingHeadersOf(envelope: JsonRpcEnvelope): Record<string, string> {
  const method = envelope.method;
  if (typeof method !== "string") return {};
  const params = envelope.params;
  const target =
    typeof params === "object" && params !== null
      ? (params as Record<string, unknown>)[method === "resources/read" ? "uri" : "name"]
      : undefined;
  const named = method === "tools/call" || method === "prompts/get" || method === "resources/read";
  return named && typeof target === "string"
    ? { "mcp-method": method, "mcp-name": routingHeaderValue(target) }
    : { "mcp-method": method };
}

function replyToServerRequest(envelope: JsonRpcEnvelope): unknown {
  return envelope.method === "ping"
    ? { jsonrpc: "2.0", id: envelope.id, result: {} }
    : { jsonrpc: "2.0", id: envelope.id, error: { code: -32601, message: "Method not found" } };
}

export interface McpToolSessionOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly clientName: string;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface McpToolSession {
  /** Resolves to the JSON-RPC `result` of `tools/call`, a `CallToolResult`. */
  readonly call: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, AcpMcpBridgeError>;
}

/**
 * One initialized MCP session over T3 Code's HTTP endpoint, terminated when
 * the scope closes. Used by the ACP terminal fallback and `t3 thread`.
 */
export const mcpToolSession = (
  options: McpToolSessionOptions,
): Effect.Effect<McpToolSession, AcpMcpBridgeError, Scope.Scope> => {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;

  const headers = () => ({
    accept: "application/json, text/event-stream",
    authorization: options.authorization,
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const send = Effect.fn("AcpMcpStdioBridge.send")(function* (
    message: unknown,
  ): Effect.fn.Return<ReadonlyArray<unknown>, AcpMcpBridgeError> {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(options.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers() },
          body: JSON.stringify(message),
          signal,
        }),
      catch: bridgeError,
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      const errorEnvelope = yield* readJsonRpcErrorResponse(response);
      return yield* new AcpMcpBridgeError(
        errorEnvelope === null
          ? { message: `T3 Code MCP endpoint responded with HTTP ${response.status}.` }
          : {
              message: `T3 Code MCP endpoint responded with HTTP ${response.status}: ${errorEnvelope.error.message}`,
              cause: errorEnvelope,
              rpcError: { code: errorEnvelope.error.code, message: errorEnvelope.error.message },
            },
      );
    }
    const payloads: Array<unknown> = [];
    yield* Stream.runForEach(responsePayloads(response, bridgeError), (payload) => {
      protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
      const envelope = asEnvelope(payload);
      if (envelope?.id !== undefined && typeof envelope.method === "string") {
        return send(replyToServerRequest(envelope)).pipe(Effect.asVoid);
      }
      payloads.push(payload);
      return Effect.void;
    });
    return payloads;
  });

  const request = Effect.fn("AcpMcpStdioBridge.request")(function* (
    method: string,
    params: unknown,
  ): Effect.fn.Return<JsonRpcEnvelope, AcpMcpBridgeError> {
    const id = `t3-cli-${nextId++}`;
    const responses = yield* send({ jsonrpc: "2.0", id, method, params });
    const envelope = asEnvelope(responses.find((entry) => asEnvelope(entry)?.id === id));
    if (envelope === null || envelope.error !== undefined) {
      const rpcError = Option.getOrUndefined(decodeRpcError(envelope?.error));
      return yield* new AcpMcpBridgeError({
        message: `T3 Code MCP ${method} failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
        ...(rpcError === undefined ? {} : { rpcError }),
      });
    }
    return envelope;
  });

  const terminate = Effect.suspend(() =>
    sessionId === null
      ? Effect.void
      : Effect.tryPromise({
          try: () =>
            fetchImplementation(options.endpoint, { method: "DELETE", headers: headers() }),
          catch: bridgeError,
        }).pipe(Effect.flatMap(discardResponseBody), Effect.ignore),
  );

  // Registered before the handshake so a session the server opened is ended
  // even when the handshake fails, and the handshake stays interruptible.
  return Effect.gen(function* () {
    yield* Effect.addFinalizer(() => terminate);
    yield* request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: options.clientName, version: "0.0.0" },
    });
    yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return {
      call: (tool, args) =>
        request("tools/call", { name: tool, arguments: args }).pipe(
          Effect.map((envelope) => envelope.result),
        ),
    } satisfies McpToolSession;
  });
};

/**
 * This is the terminal fallback for ACP agents that accept `mcpServers` in
 * `session/new` but fail to expose those tools to their model. Compliant ACP
 * agents continue to use the stdio bridge above.
 */
function callAcpMcpTool(options: {
  readonly endpoint: string;
  readonly authorization: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Effect.Effect<unknown, AcpMcpBridgeError> {
  return mcpToolSession({ ...options, clientName: "t3-code-acp-cli" }).pipe(
    Effect.flatMap((session) => session.call(options.tool, options.arguments)),
    Effect.scoped,
  );
}

export function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Effect.Effect<void> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  return Effect.gen(function* () {
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;
    let sessionGeneration = 0;
    const running = new Set<Fiber.Fiber<void>>();
    // 2026-07-28 cancels a request by closing its HTTP stream; the server ignores `notifications/cancelled`.
    const sessionless = new Map<unknown, Fiber.Fiber<void>>();

    const errorReply = (requestId: unknown, message: string, code = -32603) => ({
      jsonrpc: "2.0" as const,
      id: requestId ?? null,
      error: { code, message },
    });

    const writeMessage = (message: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        options.output.write(`${JSON.stringify(message)}\n`);
      });

    const deliverReply = (
      message: unknown,
      batchReply?: Deferred.Deferred<Option.Option<unknown>>,
    ): Effect.Effect<void> =>
      batchReply === undefined
        ? writeMessage(message)
        : Deferred.succeed(batchReply, Option.some(message)).pipe(
            Effect.flatMap((captured) => (captured ? Effect.void : writeMessage(message))),
          );

    const handleServerPayload = Effect.fn("AcpMcpStdioBridge.handleServerPayload")(function* (
      payload: unknown,
      requestGeneration: number,
      batchReply?: Deferred.Deferred<Option.Option<unknown>>,
      onResponseDelivered?: () => void,
    ): Effect.fn.Return<void> {
      for (const entry of Array.isArray(payload) ? payload : [payload]) {
        if (requestGeneration === sessionGeneration) {
          protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
        }
        if (isJsonRpcResponseMessage(entry)) {
          onResponseDelivered?.();
          if (
            batchReply !== undefined &&
            (yield* Deferred.succeed(batchReply, Option.some(entry)))
          ) {
            continue;
          }
        }
        yield* writeMessage(entry);
      }
    });

    const respondWithError = (
      requestId: unknown,
      message: string,
      code = -32603,
      batchReply?: Deferred.Deferred<Option.Option<unknown>>,
    ): Effect.Effect<void> => deliverReply(errorReply(requestId, message, code), batchReply);

    const forward: (
      line: string,
      envelope: JsonRpcEnvelope,
      batchReply?: Deferred.Deferred<Option.Option<unknown>>,
    ) => Effect.Effect<void> = Effect.fn("AcpMcpStdioBridge.forward")(function* (
      line: string,
      envelope: JsonRpcEnvelope,
      batchReply?: Deferred.Deferred<Option.Option<unknown>>,
    ) {
      let responseDelivered = false;
      yield* Effect.gen(function* () {
        // Re-initializing starts a new session; MCP rejects initialize carrying a prior session id.
        if (envelope.method === "initialize") {
          sessionGeneration += 1;
          sessionId = null;
          protocolVersion = null;
        }
        const requestGeneration = sessionGeneration;
        const requestProtocolVersion = protocolVersionClaimOf(envelope) ?? protocolVersion;
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: options.authorization,
                ...(options.toolExposure === undefined
                  ? {}
                  : { [MCP_TOOL_EXPOSURE_HEADER]: options.toolExposure }),
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
                ...(requestProtocolVersion === null
                  ? {}
                  : { "mcp-protocol-version": requestProtocolVersion }),
                ...routingHeadersOf(envelope),
              },
              body: line,
              signal,
            }),
          catch: bridgeError,
        });
        if (requestGeneration === sessionGeneration) {
          sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        }
        if (!response.ok) {
          if (envelope.id === undefined) return yield* discardResponseBody(response);
          const errorEnvelope = yield* readJsonRpcErrorResponse(response);
          responseDelivered = true;
          return yield* errorEnvelope !== null
            ? deliverReply({ ...errorEnvelope, id: errorEnvelope.id ?? envelope.id }, batchReply)
            : respondWithError(
                envelope.id,
                `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
                -32603,
                batchReply,
              );
        }
        // Long-lived subscription SSE streams emit notifications rather than a batch reply;
        // release the batch slot on stream open so sibling responses are not withheld.
        const isLongLivedSubscription =
          envelope.method === "subscriptions/listen" && isEventStreamResponse(response);
        if (isLongLivedSubscription && batchReply !== undefined) {
          yield* Deferred.succeed(batchReply, Option.none());
        }
        yield* Stream.runForEach(responsePayloads(response, bridgeError), (payload) =>
          handleServerPayload(
            payload,
            requestGeneration,
            isLongLivedSubscription ? undefined : batchReply,
            () => {
              responseDelivered = true;
            },
          ),
        );
      }).pipe(
        Effect.catchCause((cause) => {
          if (envelope.id === undefined || responseDelivered || Cause.hasInterruptsOnly(cause)) {
            return Effect.void;
          }
          const error = Cause.squash(cause);
          return respondWithError(
            envelope.id,
            `T3 Code MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
            -32603,
            batchReply,
          );
        }),
        Effect.ensuring(
          batchReply === undefined
            ? Effect.void
            : Deferred.succeed(batchReply, Option.none()).pipe(Effect.asVoid),
        ),
      );
    });

    // Order only session establishment; SSE responses must bypass it to avoid deadlock. Calls remain concurrent after initialization.
    let sessionBarrier: Effect.Effect<void> = Effect.void;
    let sessionBarrierPending = false;

    const launch = Effect.fn("AcpMcpStdioBridge.launch")(function* (
      task: Effect.Effect<void>,
      launchOptions?: {
        readonly sessionlessId?: unknown;
        readonly batchReply?: Deferred.Deferred<Option.Option<unknown>>;
      },
    ): Effect.fn.Return<void> {
      const fiber = yield* Effect.forkChild(task);
      running.add(fiber);
      const sessionlessId = launchOptions?.sessionlessId;
      const batchReply = launchOptions?.batchReply;
      if (sessionlessId !== undefined) sessionless.set(sessionlessId, fiber);
      yield* Effect.forkChild(
        Fiber.await(fiber).pipe(
          Effect.andThen(
            Effect.sync(() => {
              running.delete(fiber);
              if (sessionless.get(sessionlessId) === fiber) sessionless.delete(sessionlessId);
            }),
          ),
          Effect.andThen(
            batchReply === undefined
              ? Effect.void
              : Deferred.succeed(batchReply, Option.none()).pipe(Effect.asVoid),
          ),
        ),
      );
    });

    const dispatchEnvelope = Effect.fn("AcpMcpStdioBridge.dispatchEnvelope")(function* (
      line: string,
      value: unknown,
      batchSlots?: Array<Effect.Effect<Option.Option<unknown>>>,
    ): Effect.fn.Return<void> {
      const envelope = asEnvelope(value);
      if (envelope === null || !isValidIncomingEnvelope(envelope)) {
        const invalid = errorReply(null, "Invalid Request", -32600);
        if (batchSlots !== undefined) {
          batchSlots.push(Effect.succeedSome(invalid));
          return;
        }
        return yield* writeMessage(invalid);
      }
      const isResponse = !("method" in envelope);
      const isSessionHandshake =
        envelope.method === "initialize" || envelope.method === "notifications/initialized";
      const batchReply =
        batchSlots !== undefined && !isResponse && envelope.id !== undefined
          ? yield* Deferred.make<Option.Option<unknown>>()
          : undefined;
      if (batchReply !== undefined && batchSlots !== undefined) {
        batchSlots.push(Deferred.await(batchReply));
      }
      if (isResponse) {
        return yield* launch(forward(line, envelope));
      }
      if (isSessionHandshake) {
        const prior = sessionBarrier;
        const fiber = yield* Effect.forkChild(
          prior.pipe(Effect.andThen(forward(line, envelope, batchReply))),
        );
        running.add(fiber);
        const barrier = Fiber.await(fiber).pipe(Effect.asVoid);
        sessionBarrier = barrier;
        sessionBarrierPending = true;
        yield* Effect.forkChild(
          Fiber.await(fiber).pipe(
            Effect.andThen(
              Effect.sync(() => {
                running.delete(fiber);
                if (sessionBarrier === barrier) sessionBarrierPending = false;
              }),
            ),
            Effect.andThen(
              batchReply === undefined
                ? Effect.void
                : Deferred.succeed(batchReply, Option.none()).pipe(Effect.asVoid),
            ),
          ),
        );
        return;
      }
      if (envelope.id === undefined && envelope.method === "notifications/cancelled") {
        const params = envelope.params;
        const cancelled = sessionless.get(
          typeof params === "object" && params !== null
            ? (params as { readonly requestId?: unknown }).requestId
            : undefined,
        );
        if (cancelled !== undefined) return yield* Fiber.interrupt(cancelled);
      }
      const task = sessionBarrierPending
        ? sessionBarrier.pipe(Effect.andThen(forward(line, envelope, batchReply)))
        : forward(line, envelope, batchReply);
      return yield* launch(task, {
        ...(protocolVersionClaimOf(envelope) === null ? {} : { sessionlessId: envelope.id }),
        ...(batchReply === undefined ? {} : { batchReply }),
      });
    });

    const dispatch = Effect.fn("AcpMcpStdioBridge.dispatch")(function* (
      line: string,
    ): Effect.fn.Return<void> {
      if (line.trim().length === 0) return;
      const parsed = decodeJsonLine(line);
      if (Option.isNone(parsed)) return yield* respondWithError(null, "Parse error", -32700);
      if (Array.isArray(parsed.value)) {
        if (parsed.value.length === 0) {
          return yield* respondWithError(null, "Invalid Request", -32600);
        }
        const batchSlots: Array<Effect.Effect<Option.Option<unknown>>> = [];
        for (const entry of parsed.value) {
          yield* dispatchEnvelope(JSON.stringify(entry), entry, batchSlots);
        }
        if (batchSlots.length === 0) return;
        return yield* launch(
          Effect.forEach(batchSlots, (slot) => slot).pipe(
            Effect.flatMap((entries) => {
              const replies = entries.flatMap((entry) =>
                Option.isSome(entry) ? [entry.value] : [],
              );
              return replies.length > 0 ? writeMessage(replies) : Effect.void;
            }),
          ),
        );
      }
      return yield* dispatchEnvelope(line, parsed.value);
    });

    // node:readline also splits on U+2028/U+2029, which JSON.stringify leaves raw inside strings.
    yield* Stream.fromAsyncIterable(options.input, bridgeError).pipe(
      Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(dispatch),
      Effect.ignoreCause,
    );
    yield* Fiber.awaitAll(running);
  });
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
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        endpoint,
        authorization,
        ...(toolExposure === undefined ? {} : { toolExposure }),
        input: process.stdin,
        output: process.stdout,
      }),
    );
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
  const outcome = await Effect.runPromise(
    Effect.result(
      callAcpMcpTool({
        endpoint,
        authorization,
        tool,
        arguments: parsed as Record<string, unknown>,
      }),
    ),
  );
  // Agents often pipe or truncate terminal output, so a failure is one line, never a stack.
  if (Result.isFailure(outcome)) {
    const { rpcError, message } = outcome.failure;
    // Effect's MCP server words an unknown or hidden tool exactly this way.
    const missing = rpcError?.code === -32602 && rpcError.message === `Tool '${tool}' not found`;
    process.stderr.write(
      missing
        ? `acp-mcp-call: Tool '${tool}' not found. This command reaches only T3 Code's own tools; tools of other MCP servers are not served here.\n`
        : `acp-mcp-call ${tool} failed: ${message.replaceAll(/\s*\n\s*/g, " ")}\n`,
    );
    process.exitCode = 1;
    return;
  }
  let result = outcome.success;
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
