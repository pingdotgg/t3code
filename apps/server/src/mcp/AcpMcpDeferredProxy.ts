// Proxy user MCP servers behind a compact 2-tool surface (`tool_search` + `tool_call`) for ACP
// harnesses like Antigravity whose shared eager schema budget silently evicts the largest tools.
// Relay JSON-RPC verbatim; schema decoding would reject foreign payloads.
// @effect-diagnostics globalJsonInEffect:off nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { discardResponseBody, responsePayloads } from "@t3tools/shared/mcpResponsePayloads";

const PROXY_TOOL_SEARCH = "tool_search";
const PROXY_TOOL_CALL = "tool_call";

class AcpMcpProxyError extends Schema.TaggedError<AcpMcpProxyError>()("AcpMcpProxyError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const isProxyError = Schema.is(AcpMcpProxyError);

const proxyError = (cause: unknown): AcpMcpProxyError =>
  isProxyError(cause)
    ? cause
    : new AcpMcpProxyError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
const MAX_LIST_PAGES = 20;
const MAX_LIST_TOOLS = 5_000;
const WINDOWS_SHELL_META_CHARS = /([()%!^"<>&|])/g;

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface JsonRpcEnvelope {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface UpstreamMcpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly [key: string]: unknown;
}

export type AcpMcpDeferredProxyUpstream =
  | {
      readonly type: "http";
      readonly endpoint: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
    }
  | {
      readonly type: "stdio";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string>>;
      readonly baseEnv?: NodeJS.ProcessEnv;
      readonly platform?: NodeJS.Platform;
    };

export interface AcpMcpDeferredProxyOptions {
  readonly serverName: string;
  readonly upstream: AcpMcpDeferredProxyUpstream;
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): unknown };
}

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8Bytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Matches the `{ name, description, parameters }` schema footprint agy accounts against its budget. */
export function agyToolSchemaBytes(tool: UpstreamMcpTool): number {
  return utf8Bytes({
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.inputSchema ?? { type: "object", properties: {} },
  });
}

function buildProxyTools(serverName: string, toolCount: number): ReadonlyArray<UpstreamMcpTool> {
  return [
    {
      name: PROXY_TOOL_SEARCH,
      description: `Search ${toolCount} tools on ${serverName} by name or keyword (pass "" to list all). Invoke found tools via ${PROXY_TOOL_CALL}.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
        },
        required: ["query"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: PROXY_TOOL_CALL,
      description: `Invoke a tool on ${serverName} by exact name (find schemas with ${PROXY_TOOL_SEARCH} first).`,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["name"],
      },
    },
  ];
}

function tokenize(text: string): ReadonlyArray<string> {
  const withCamelSplit = text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2");
  return withCamelSplit
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function scoreTool(tool: UpstreamMcpTool, rawQuery: string, terms: ReadonlyArray<string>): number {
  const nameLower = tool.name.toLowerCase();
  const queryLower = rawQuery.trim().toLowerCase();
  if (queryLower.length === 0) return 0;
  let total = 0;
  if (nameLower === queryLower) total += 100;
  else if (nameLower.includes(queryLower)) total += 20;
  const nameTokens = new Set(tokenize(tool.name));
  const descLower = (tool.description ?? "").toLowerCase();
  for (const term of terms) {
    if (nameTokens.has(term)) total += 10;
    else if (nameLower.includes(term)) total += 3;
    else if (descLower.includes(term)) total += 1;
  }
  return total;
}

/** Strips verbose nested prose from an oversized JSON schema while keeping all keys, types, enums and required fields. */
function compactJsonSchema(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => compactJsonSchema(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "description" || key === "title" || key === "examples") continue;
    out[key] = compactJsonSchema(entry, depth + 1);
  }
  return out;
}

function truncateText(text: string | undefined, maxChars: number): string {
  const value = text ?? "";
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function packCompactToolIndex(tools: ReadonlyArray<UpstreamMcpTool>): {
  readonly totalTools: number;
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  readonly truncated?: boolean;
} {
  const withDesc: Array<{ readonly name: string; readonly description?: string }> = [];
  let fitsAllWithDesc = true;
  for (const tool of tools) {
    const entry = {
      name: tool.name,
      ...(tool.description ? { description: truncateText(tool.description, 100) } : {}),
    };
    if (
      utf8Bytes({ totalTools: tools.length, tools: [...withDesc, entry] }) <= MAX_PROXY_SCHEMA_BYTES
    ) {
      withDesc.push(entry);
    } else {
      fitsAllWithDesc = false;
      break;
    }
  }
  if (fitsAllWithDesc) {
    return { totalTools: tools.length, tools: withDesc };
  }
  // Fall back to name-only entries so servers with 100+ tools still show every tool name.
  const namesOnly: Array<{ readonly name: string }> = [];
  let truncated = false;
  for (const tool of tools) {
    const entry = { name: tool.name };
    if (
      utf8Bytes({ totalTools: tools.length, tools: [...namesOnly, entry], truncated: true }) <=
      MAX_PROXY_SCHEMA_BYTES
    ) {
      namesOnly.push(entry);
    } else {
      truncated = true;
      break;
    }
  }
  return {
    totalTools: tools.length,
    tools: namesOnly,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function searchUpstreamTools(
  tools: ReadonlyArray<UpstreamMcpTool>,
  query: string,
): Record<string, unknown> {
  const trimmed = query.trim();
  const terms = tokenize(trimmed);
  if (trimmed === "" || trimmed === "*" || trimmed.toLowerCase() === "all" || terms.length === 0) {
    return packCompactToolIndex(tools);
  }

  const matched = tools
    .map((tool) => ({ tool, score: scoreTool(tool, trimmed, terms) }))
    .filter((entry) => entry.score > 0)
    .toSorted(
      (left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name),
    )
    .slice(0, MAX_RESULTS)
    .map((entry) => entry.tool);

  if (matched.length === 0) {
    const available: Array<string> = [];
    for (const tool of tools) {
      if (
        utf8Bytes({
          totalTools: tools.length,
          tools: [],
          availableTools: [...available, tool.name],
        }) <= MAX_PROXY_SCHEMA_BYTES
      ) {
        available.push(tool.name);
      } else {
        break;
      }
    }
    return { totalTools: tools.length, tools: [], availableTools: available };
  }

  const results: Array<{
    readonly name: string;
    readonly description: string;
    readonly inputSchema?: unknown;
  }> = [];

  for (const tool of matched) {
    const description = tool.description ?? "";
    const withSchema = {
      name: tool.name,
      description,
      ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
    };
    if (
      utf8Bytes({ totalTools: tools.length, tools: [...results, withSchema] }) <=
      MAX_PROXY_SCHEMA_BYTES
    ) {
      results.push(withSchema);
      continue;
    }
    if (results.length === 0) {
      // Never drop the schema of the top match: compact nested descriptions so large tools (9-18 KB) stay callable.
      const compacted = {
        name: tool.name,
        description: truncateText(description, 400),
        ...(tool.inputSchema === undefined
          ? {}
          : { inputSchema: compactJsonSchema(tool.inputSchema) }),
      };
      results.push(compacted);
      continue;
    }
    const compact = {
      name: tool.name,
      description: truncateText(description, 200),
    };
    if (
      utf8Bytes({ totalTools: tools.length, tools: [...results, compact] }) <=
      MAX_PROXY_SCHEMA_BYTES
    ) {
      results.push(compact);
      continue;
    }
    break;
  }

  return { totalTools: tools.length, tools: results };
}

function parseUpstreamTools(result: unknown): {
  readonly tools: ReadonlyArray<UpstreamMcpTool>;
  readonly nextCursor?: string;
} {
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    return { tools: [] };
  }
  const tools = result.tools.filter(
    (entry): entry is UpstreamMcpTool =>
      isRecord(entry) && typeof entry.name === "string" && entry.name.length > 0,
  );
  const nextCursor =
    typeof result.nextCursor === "string" && result.nextCursor.length > 0
      ? result.nextCursor
      : undefined;
  return { tools, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

function escapeWindowsShellArg(arg: string): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

function buildUpstreamStdioEnv(
  baseEnv: NodeJS.ProcessEnv,
  configuredEnv: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key === "ELECTRON_RUN_AS_NODE" || key.startsWith("T3_ACP_MCP_PROXY_")) continue;
    next[key] = value;
  }
  if (configuredEnv !== undefined) {
    for (const [key, value] of Object.entries(configuredEnv)) {
      next[key] = value;
    }
  }
  return next;
}

interface UpstreamTransport {
  /** Sends a JSON-RPC request and awaits its matching response envelope. */
  readonly request: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<JsonRpcEnvelope, AcpMcpProxyError>;
  /** Forwards a raw client message (request, notification, or response to a server request). */
  readonly forward: (line: string, envelope: JsonRpcEnvelope) => Effect.Effect<void>;
  /** Cleans up the upstream session / child process. */
  readonly close: Effect.Effect<void>;
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function makeHttpUpstream(
  config: Extract<AcpMcpDeferredProxyUpstream, { readonly type: "http" }>,
  onServerMessage: (message: JsonRpcEnvelope) => Effect.Effect<void>,
): UpstreamTransport {
  const fetchImpl = config.fetchImplementation ?? fetch;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextInternalId = 1;

  // Preserve configured headers without colliding case-insensitively with transport framing headers.
  const baseHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    const lower = key.toLowerCase();
    if (
      lower === "content-type" ||
      lower === "accept" ||
      lower === "mcp-session-id" ||
      lower === "mcp-protocol-version"
    ) {
      continue;
    }
    baseHeaders[key] = value;
  }

  const requestHeaders = () => ({
    ...baseHeaders,
    accept: "application/json, text/event-stream",
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const postRaw = Effect.fn("AcpMcpDeferredProxy.httpPost")(function* (
    body: string,
    onPayload: (payload: unknown) => Effect.Effect<void>,
  ): Effect.fn.Return<void, AcpMcpProxyError> {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImpl(config.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...requestHeaders() },
          body,
          signal,
        }),
      catch: proxyError,
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      yield* discardResponseBody(response);
      return yield* new AcpMcpProxyError({
        message: `MCP upstream responded with HTTP ${response.status}.`,
      });
    }
    yield* Stream.runForEach(responsePayloads(response, proxyError), (payload) =>
      Effect.gen(function* () {
        for (const entry of Array.isArray(payload) ? payload : [payload]) {
          protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
          yield* onPayload(entry);
        }
      }),
    );
  });

  return {
    request: Effect.fn("AcpMcpDeferredProxy.httpRequest")(function* (method, params) {
      const id = `t3-proxy-${nextInternalId++}`;
      let matched: JsonRpcEnvelope | undefined;
      const message = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      };
      yield* postRaw(JSON.stringify(message), (entry) => {
        const env = asEnvelope(entry);
        if (env === null) return Effect.void;
        if (env.id === id && ("result" in env || "error" in env)) {
          matched = env;
          return Effect.void;
        }
        return onServerMessage(env);
      });
      if (matched === undefined) {
        return yield* new AcpMcpProxyError({
          message: `MCP upstream returned no response for ${method}.`,
        });
      }
      return matched;
    }),
    forward: (line, envelope) =>
      postRaw(line, (entry) => {
        const env = asEnvelope(entry);
        return env === null ? Effect.void : onServerMessage(env);
      }).pipe(
        Effect.catchCause((cause) => {
          if (envelope.id === undefined) return Effect.void;
          const error = Cause.squash(cause);
          return onServerMessage({
            jsonrpc: "2.0",
            id: envelope.id,
            error: {
              code: -32603,
              message: `MCP proxy request failed: ${error instanceof Error ? error.message : String(error)}`,
            },
          });
        }),
      ),
    close: Effect.suspend(() =>
      sessionId === null
        ? Effect.void
        : Effect.tryPromise({
            try: () =>
              fetchImpl(config.endpoint, {
                method: "DELETE",
                headers: requestHeaders(),
              }),
            catch: () => undefined,
          }).pipe(Effect.flatMap(discardResponseBody), Effect.ignore),
    ),
  };
}

const makeStdioUpstream = Effect.fn("AcpMcpDeferredProxy.makeStdioUpstream")(function* (
  config: Extract<AcpMcpDeferredProxyUpstream, { readonly type: "stdio" }>,
  onServerMessage: (message: JsonRpcEnvelope) => Effect.Effect<void>,
): Effect.fn.Return<UpstreamTransport> {
  const useShell =
    config.platform === "win32" &&
    [".cmd", ".bat"].includes(NodePath.win32.extname(config.command).toLowerCase());
  const spawnCommand = useShell
    ? [config.command, ...config.args].map(escapeWindowsShellArg).join(" ")
    : config.command;
  const spawnArgs = useShell ? [] : [...config.args];

  const child = NodeChildProcess.spawn(spawnCommand, spawnArgs, {
    env: buildUpstreamStdioEnv(config.baseEnv ?? {}, config.env),
    stdio: ["pipe", "pipe", "inherit"],
    shell: useShell,
  });

  const services = yield* Effect.context<never>();
  const runCallback = Effect.runPromiseWith(services);

  const pendingInternal = new Map<string, Deferred.Deferred<JsonRpcEnvelope, AcpMcpProxyError>>();
  const pendingForwarded = new Map<unknown, Deferred.Deferred<void>>();
  let nextInternalId = 1;
  let closedError: AcpMcpProxyError | undefined;

  const failAllPending = Effect.fn("AcpMcpDeferredProxy.stdioFailAllPending")(function* (
    error: AcpMcpProxyError,
  ) {
    if (closedError === undefined) closedError = error;
    const internalEntries = [...pendingInternal.entries()];
    pendingInternal.clear();
    for (const [, deferred] of internalEntries) {
      yield* Deferred.fail(deferred, error).pipe(Effect.ignore);
    }
    const forwardedEntries = [...pendingForwarded.entries()];
    pendingForwarded.clear();
    for (const [id, deferred] of forwardedEntries) {
      yield* onServerMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: error.message },
      });
      yield* Deferred.succeed(deferred, undefined).pipe(Effect.ignore);
    }
  });

  child.on("error", (err) => {
    void runCallback(
      failAllPending(
        new AcpMcpProxyError({
          message: `Failed to start MCP server '${config.command}': ${err.message}`,
          cause: err,
        }),
      ),
    );
  });
  child.on("close", (code, signal) => {
    const detail =
      signal !== null ? `signal ${signal}` : code !== null ? `exit code ${code}` : "unknown exit";
    void runCallback(
      failAllPending(
        new AcpMcpProxyError({
          message: `MCP server '${config.command}' exited (${detail}).`,
        }),
      ),
    );
  });

  const writeLine = (line: string): Effect.Effect<void, AcpMcpProxyError> =>
    Effect.suspend(() => {
      if (closedError !== undefined) return Effect.fail(closedError);
      if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
        return Effect.fail(
          new AcpMcpProxyError({
            message: `MCP server '${config.command}' stdin is closed.`,
          }),
        );
      }
      return Effect.try({
        try: () => {
          child.stdin.write(`${line}\n`);
        },
        catch: proxyError,
      });
    });

  const readerFiber = yield* Effect.forkChild(
    Stream.fromAsyncIterable(child.stdout, proxyError).pipe(
      Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        if (line.trim().length === 0) return Effect.void;
        const parsed = decodeJsonLine(line);
        if (Option.isNone(parsed)) return Effect.void;
        const entries = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
        return Effect.forEach(
          entries,
          (entry) => {
            const env = asEnvelope(entry);
            if (env === null) return Effect.void;
            if (
              typeof env.id === "string" &&
              pendingInternal.has(env.id) &&
              ("result" in env || "error" in env)
            ) {
              const deferred = pendingInternal.get(env.id)!;
              pendingInternal.delete(env.id);
              return Deferred.succeed(deferred, env).pipe(Effect.asVoid);
            }
            if (env.id !== undefined && ("result" in env || "error" in env)) {
              const forwarded = pendingForwarded.get(env.id);
              if (forwarded !== undefined) {
                pendingForwarded.delete(env.id);
                return onServerMessage(env).pipe(
                  Effect.andThen(Deferred.succeed(forwarded, undefined)),
                  Effect.asVoid,
                );
              }
            }
            return onServerMessage(env);
          },
          { discard: true },
        );
      }),
      Effect.ignoreCause,
    ),
  );

  return {
    request: Effect.fn("AcpMcpDeferredProxy.stdioRequest")(function* (method, params) {
      if (closedError !== undefined) return yield* closedError;
      const id = `t3-proxy-${nextInternalId++}`;
      const deferred = yield* Deferred.make<JsonRpcEnvelope, AcpMcpProxyError>();
      pendingInternal.set(id, deferred);
      const message = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      };
      yield* writeLine(JSON.stringify(message)).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            pendingInternal.delete(id);
          }).pipe(Effect.andThen(Deferred.fail(deferred, error)), Effect.ignore),
        ),
      );
      return yield* Deferred.await(deferred);
    }),
    forward: Effect.fn("AcpMcpDeferredProxy.stdioForward")(function* (line, envelope) {
      const isClientRequest = envelope.id !== undefined && typeof envelope.method === "string";
      const done = isClientRequest ? yield* Deferred.make<void>() : undefined;
      if (isClientRequest && done !== undefined) pendingForwarded.set(envelope.id, done);
      const wrote = yield* writeLine(line).pipe(
        Effect.as(true),
        Effect.catch((error) => {
          if (isClientRequest) pendingForwarded.delete(envelope.id);
          if (envelope.id === undefined) return Effect.succeed(false);
          return onServerMessage({
            jsonrpc: "2.0",
            id: envelope.id,
            error: { code: -32603, message: error.message },
          }).pipe(Effect.as(false));
        }),
      );
      if (wrote && done !== undefined) {
        yield* Deferred.await(done);
      }
    }),
    close: Effect.gen(function* () {
      yield* Effect.sync(() => {
        try {
          child.stdin.end();
        } catch {
          // Ignore already-closed stdin.
        }
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      });
      yield* Fiber.interrupt(readerFiber).pipe(Effect.ignore);
    }),
  } satisfies UpstreamTransport;
});

export const runAcpMcpDeferredProxy = Effect.fn("AcpMcpDeferredProxy.run")(function* (
  options: AcpMcpDeferredProxyOptions,
): Effect.fn.Return<void> {
  const running = new Set<Fiber.Fiber<void>>();
  let cachedTools: ReadonlyArray<UpstreamMcpTool> | undefined;
  let exposureMode: "none" | "passthrough" | "proxy" = "none";
  let fetchToolsInFlight:
    | Deferred.Deferred<ReadonlyArray<UpstreamMcpTool>, AcpMcpProxyError>
    | undefined;

  const writeMessage = (message: unknown): Effect.Effect<void> =>
    Effect.sync(() => {
      options.output.write(`${JSON.stringify(message)}\n`);
    });

  const respondWithError = (
    requestId: unknown,
    message: string,
    code = -32603,
  ): Effect.Effect<void> =>
    writeMessage({
      jsonrpc: "2.0",
      id: requestId ?? null,
      error: { code, message },
    });

  const handleServerMessage = (envelope: JsonRpcEnvelope): Effect.Effect<void> => {
    if (envelope.method === "notifications/tools/list_changed" && envelope.id === undefined) {
      cachedTools = undefined;
      // In fixed proxy mode, the 2-tool list doesn't change; avoid invalidating prompt caches.
      if (exposureMode === "proxy") return Effect.void;
    }
    return writeMessage(envelope);
  };

  const upstream: UpstreamTransport =
    options.upstream.type === "http"
      ? makeHttpUpstream(options.upstream, handleServerMessage)
      : yield* makeStdioUpstream(options.upstream, handleServerMessage);

  const fetchAllUpstreamTools = Effect.fn("AcpMcpDeferredProxy.fetchAllUpstreamTools")(function* (
    forceRefresh: boolean,
  ): Effect.fn.Return<ReadonlyArray<UpstreamMcpTool>, AcpMcpProxyError> {
    if (!forceRefresh && cachedTools !== undefined) return cachedTools;
    if (fetchToolsInFlight !== undefined) {
      return yield* Deferred.await(fetchToolsInFlight);
    }
    const inFlight = yield* Deferred.make<ReadonlyArray<UpstreamMcpTool>, AcpMcpProxyError>();
    fetchToolsInFlight = inFlight;
    return yield* Effect.gen(function* () {
      const all: Array<UpstreamMcpTool> = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const response = yield* upstream.request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
        );
        if (response.error !== undefined) {
          const message =
            isRecord(response.error) && typeof response.error.message === "string"
              ? response.error.message
              : JSON.stringify(response.error);
          return yield* new AcpMcpProxyError({ message });
        }
        const parsed = parseUpstreamTools(response.result);
        for (const tool of parsed.tools) {
          if (all.length >= MAX_LIST_TOOLS) break;
          all.push(tool);
        }
        if (
          parsed.nextCursor === undefined ||
          seenCursors.has(parsed.nextCursor) ||
          all.length >= MAX_LIST_TOOLS
        ) {
          break;
        }
        seenCursors.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      }
      cachedTools = all;
      return all as ReadonlyArray<UpstreamMcpTool>;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (fetchToolsInFlight === inFlight) fetchToolsInFlight = undefined;
          yield* Deferred.done(inFlight, exit).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const classifyExposure = (tools: ReadonlyArray<UpstreamMcpTool>) => {
    if (tools.length === 0) {
      exposureMode = "none";
      return { mode: "none" as const, tools: [] as ReadonlyArray<UpstreamMcpTool> };
    }
    const proxyTools = buildProxyTools(options.serverName, tools.length);
    const proxyBytes = proxyTools.reduce((sum, tool) => sum + agyToolSchemaBytes(tool), 0);
    const upstreamBytes = tools.reduce((sum, tool) => sum + agyToolSchemaBytes(tool), 0);
    if (upstreamBytes <= proxyBytes) {
      exposureMode = "passthrough";
      return { mode: "passthrough" as const, tools };
    }
    exposureMode = "proxy";
    return { mode: "proxy" as const, tools: proxyTools };
  };

  const handleToolsList = Effect.fn("AcpMcpDeferredProxy.handleToolsList")(
    function* (envelope: JsonRpcEnvelope) {
      const tools = yield* fetchAllUpstreamTools(true);
      const classified = classifyExposure(tools);
      return yield* writeMessage({
        jsonrpc: "2.0",
        id: envelope.id,
        result: { tools: classified.tools },
      });
    },
    (effect, envelope) =>
      effect.pipe(
        Effect.catch((error) =>
          respondWithError(
            envelope.id,
            `Failed to list tools from ${options.serverName}: ${error.message}`,
          ),
        ),
      ),
  );

  const handleProxyToolSearch = Effect.fn("AcpMcpDeferredProxy.handleProxyToolSearch")(
    function* (requestId: unknown, args: Record<string, unknown> | undefined) {
      const rawQuery = args?.query;
      if (rawQuery !== undefined && typeof rawQuery !== "string") {
        return yield* respondWithError(requestId, "query must be a string.", -32602);
      }
      const tools = yield* fetchAllUpstreamTools(false);
      const payload = searchUpstreamTools(tools, rawQuery ?? "");
      return yield* writeMessage({
        jsonrpc: "2.0",
        id: requestId,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      });
    },
    (effect, requestId) =>
      effect.pipe(
        Effect.catch((error) =>
          respondWithError(
            requestId,
            `Failed to search tools on ${options.serverName}: ${error.message}`,
          ),
        ),
      ),
  );

  const handleProxyToolCall = Effect.fn("AcpMcpDeferredProxy.handleProxyToolCall")(
    function* (requestId: unknown, args: Record<string, unknown> | undefined) {
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      if (name.length === 0) {
        return yield* respondWithError(requestId, "name is required.", -32602);
      }
      const rawArgs = args?.arguments;
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        return yield* respondWithError(requestId, "arguments must be a JSON object.", -32602);
      }
      const upstreamResponse = yield* upstream.request("tools/call", {
        name,
        arguments: rawArgs ?? {},
      });
      if (upstreamResponse.error !== undefined) {
        const err = isRecord(upstreamResponse.error) ? upstreamResponse.error : undefined;
        const code = typeof err?.code === "number" ? err.code : -32603;
        const message =
          typeof err?.message === "string" ? err.message : JSON.stringify(upstreamResponse.error);
        if (code === -32602) {
          const knownTool = cachedTools?.find((candidate) => candidate.name === name);
          if (knownTool?.inputSchema !== undefined) {
            return yield* writeMessage({
              jsonrpc: "2.0",
              id: requestId,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `${message}\nExpected inputSchema: ${JSON.stringify(knownTool.inputSchema)}`,
                  },
                ],
              },
            });
          }
        }
        return yield* writeMessage({
          jsonrpc: "2.0",
          id: requestId,
          error: upstreamResponse.error,
        });
      }
      return yield* writeMessage({
        jsonrpc: "2.0",
        id: requestId,
        result: upstreamResponse.result,
      });
    },
    (effect, requestId) =>
      effect.pipe(
        Effect.catch((error) =>
          respondWithError(
            requestId,
            `Failed to invoke tool on ${options.serverName}: ${error.message}`,
          ),
        ),
      ),
  );

  const handleClientMessage = Effect.fn("AcpMcpDeferredProxy.handleClientMessage")(function* (
    line: string,
    envelope: JsonRpcEnvelope,
  ) {
    if (envelope.method === "tools/list" && envelope.id !== undefined) {
      return yield* handleToolsList(envelope);
    }
    if (envelope.method === "tools/call" && envelope.id !== undefined) {
      const params = isRecord(envelope.params) ? envelope.params : undefined;
      const toolName = typeof params?.name === "string" ? params.name : "";
      const toolArgs = isRecord(params?.arguments) ? params.arguments : undefined;
      if (
        (toolName === PROXY_TOOL_SEARCH || toolName === PROXY_TOOL_CALL) &&
        exposureMode === "none" &&
        cachedTools === undefined
      ) {
        // A resumed session may invoke tool_search/tool_call before calling tools/list.
        const loaded = yield* fetchAllUpstreamTools(false).pipe(Effect.option);
        if (Option.isSome(loaded)) classifyExposure(loaded.value);
      }
      if (exposureMode === "proxy") {
        if (toolName === PROXY_TOOL_SEARCH) {
          return yield* handleProxyToolSearch(envelope.id, toolArgs);
        }
        if (toolName === PROXY_TOOL_CALL) {
          return yield* handleProxyToolCall(envelope.id, toolArgs);
        }
      }
    }
    return yield* upstream.forward(line, envelope);
  });

  let sessionBarrier: Effect.Effect<void> = Effect.void;
  let sessionBarrierPending = false;

  const launch = Effect.fn("AcpMcpDeferredProxy.launch")(function* (task: Effect.Effect<void>) {
    const fiber = yield* Effect.forkChild(task);
    running.add(fiber);
    yield* Effect.forkChild(
      Fiber.await(fiber).pipe(
        Effect.andThen(
          Effect.sync(() => {
            running.delete(fiber);
          }),
        ),
      ),
    );
  });

  const dispatch = Effect.fn("AcpMcpDeferredProxy.dispatch")(function* (line: string) {
    if (line.trim().length === 0) return;
    const parsed = decodeJsonLine(line);
    if (Option.isNone(parsed)) {
      return yield* respondWithError(null, "Parse error", -32700);
    }
    const envelope = asEnvelope(parsed.value);
    if (envelope === null) return;
    const isResponse = envelope.id !== undefined && ("result" in envelope || "error" in envelope);
    const isSessionHandshake =
      envelope.method === "initialize" || envelope.method === "notifications/initialized";
    if (isResponse) {
      return yield* launch(upstream.forward(line, envelope));
    }
    if (isSessionHandshake) {
      const prior = sessionBarrier;
      const fiber = yield* Effect.forkChild(
        prior.pipe(Effect.andThen(upstream.forward(line, envelope))),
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
        ),
      );
      return;
    }
    const task = sessionBarrierPending
      ? sessionBarrier.pipe(Effect.andThen(handleClientMessage(line, envelope)))
      : handleClientMessage(line, envelope);
    return yield* launch(task);
  });

  yield* Stream.fromAsyncIterable(options.input, proxyError).pipe(
    Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(dispatch),
    Effect.ignoreCause,
  );
  yield* Fiber.awaitAll(running);
  yield* upstream.close;
});
