// oxlint-disable effecttsgo/global-json-in-effect -- serializes an opaque MCP message for the HTTP body; no schema describes it
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { McpProtocol, McpSchema } from "effect/ai";
import type * as AcpSchema from "effect-acp/compat";
import type { AcpError } from "effect-acp/errors";

import { responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const SERVER_ID = "t3-code";
const REQUEST_SCOPED_PROTOCOL_VERSION = McpProtocol.v2026_07_28.protocolVersion;
// Runtime teardown waits on disconnect, so an endpoint that never answers must not hold it.
const DISCONNECT_TIMEOUT = "5 seconds";

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

interface Connection {
  readonly mutex: Semaphore.Semaphore;
  sessionId: string | null;
  protocolVersion: string | null;
  /** Bumped by each initialize, so replies to earlier requests cannot restore the old session. */
  generation: number;
  nextRequestId: number;
}

export class AcpMcpOverAcpError extends Schema.TaggedError<AcpMcpOverAcpError>()(
  "AcpMcpOverAcpError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isAcpMcpOverAcpError = Schema.is(AcpMcpOverAcpError);

const bridgeError = (cause: unknown): AcpMcpOverAcpError =>
  isAcpMcpOverAcpError(cause)
    ? cause
    : new AcpMcpOverAcpError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const transportError = (cause: unknown) =>
  new AcpMcpOverAcpError({ message: "MCP transport failed.", cause });

const asEnvelope = (value: unknown): JsonRpcEnvelope | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : null;

const isJson = Schema.is(Schema.Json);
const isMcpResponse = Schema.is(McpSchema.JsonRpcResponse);
const isMcpNotification = Schema.is(McpSchema.JsonRpcNotification);
const isMcpParams = Schema.is(Schema.Record(Schema.String, Schema.Json));
const isMcpDiscoveryResult = Schema.is(
  Schema.Struct({ supportedVersions: Schema.Array(Schema.String) }),
);

type NotifyMcp = (notification: AcpSchema.RequestScopedMcpMessage) => Effect.Effect<void, AcpError>;

function routingName({ method, params }: AcpSchema.RequestScopedMcpMessage): string | undefined {
  const name =
    method === "resources/read"
      ? params?.uri
      : method === "tools/call" || method === "prompts/get"
        ? params?.name
        : undefined;
  if (typeof name !== "string") return undefined;
  // MCP HTTP requires base64 wrapping for routing names outside visible ASCII.
  return /^[\x20-\x7e]*$/.test(name) && name.trim() === name && !/^=\?base64\?.*\?=$/.test(name)
    ? name
    : `=?base64?${Buffer.from(name).toString("base64")}?=`;
}

function protocolVersionOf(payload: unknown): string | null {
  const result = asEnvelope(payload)?.result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const protocolVersion = (result as { readonly protocolVersion?: unknown }).protocolVersion;
  return typeof protocolVersion === "string" && protocolVersion.length > 0 ? protocolVersion : null;
}

function errorMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    return "The MCP server returned an error.";
  }
  const message = (error as { readonly message?: unknown }).message;
  return typeof message === "string" && message.length > 0
    ? message
    : "The MCP server returned an error.";
}

export interface AcpMcpOverAcpBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode | undefined;
  readonly allocateConnectionId: Effect.Effect<string>;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface AcpMcpOverAcpBridge {
  readonly connect: (
    request: AcpSchema.ConnectMcpRequest,
  ) => Effect.Effect<AcpSchema.ConnectMcpResponse, AcpMcpOverAcpError>;
  readonly message: (
    request: AcpSchema.MessageMcpRequest,
    notify?: NotifyMcp,
  ) => Effect.Effect<AcpSchema.MessageMcpResponse, AcpMcpOverAcpError>;
  readonly notification: (
    request: AcpSchema.MessageMcpNotification,
  ) => Effect.Effect<void, AcpMcpOverAcpError>;
  readonly disconnect: (
    request: AcpSchema.DisconnectMcpRequest,
  ) => Effect.Effect<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError>;
  /** Fails every call in flight, so Stop releases their HTTP responses. */
  readonly stopCalls: Effect.Effect<void>;
  readonly dispose: Effect.Effect<void>;
}

export const makeAcpMcpOverAcpBridge = Effect.fn("AcpMcpOverAcpBridge.make")(function* (
  options: AcpMcpOverAcpBridgeOptions,
): Effect.fn.Return<AcpMcpOverAcpBridge> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const connections = yield* Effect.sync(() => new Map<string, Connection>());
  const activeRequests = new Set<string>();
  const disposed = yield* Deferred.make<never, AcpMcpOverAcpError>();
  let callsStopped = yield* Deferred.make<never, AcpMcpOverAcpError>();

  const connectionFor = (connectionId: string): Effect.Effect<Connection, AcpMcpOverAcpError> =>
    Effect.suspend(() => {
      const connection = connections.get(connectionId);
      return connection === undefined
        ? Effect.fail(
            new AcpMcpOverAcpError({
              message: `Unknown MCP-over-ACP connection "${connectionId}".`,
            }),
          )
        : Effect.succeed(connection);
    });

  // Only initialization needs ordering; negotiated calls may wait independently.
  const untilNegotiated = <A, E>(connection: Connection, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() =>
      connection.protocolVersion === null ? connection.mutex.withPermits(1)(effect) : effect,
    );

  const post = Effect.fnUntraced(function* (
    message: unknown,
    headers: Record<string, string>,
    onError: typeof bridgeError = bridgeError,
  ) {
    const body = JSON.stringify(message);
    if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES) {
      return yield* new AcpMcpOverAcpError({ message: "MCP-over-ACP message exceeds 8 MiB." });
    }
    return yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(options.endpoint, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: options.authorization,
            ...(options.toolExposure === undefined
              ? {}
              : { [MCP_TOOL_EXPOSURE_HEADER]: options.toolExposure }),
            ...headers,
          },
          body,
        }),
      catch: onError,
    });
  });

  const sendNow = (
    connection: Connection,
    message: unknown,
  ): Effect.Effect<ReadonlyArray<unknown>, AcpMcpOverAcpError> =>
    Effect.suspend(() => {
      // MCP rejects an initialize that carries a prior session id.
      if (asEnvelope(message)?.method === "initialize") {
        connection.generation += 1;
        connection.sessionId = null;
        connection.protocolVersion = null;
      }
      const generation = connection.generation;
      return untilNegotiated(
        connection,
        Effect.gen(function* () {
          const response = yield* post(message, {
            ...(connection.sessionId === null ? {} : { "mcp-session-id": connection.sessionId }),
            ...(connection.protocolVersion === null
              ? {}
              : { "mcp-protocol-version": connection.protocolVersion }),
          });
          if (generation === connection.generation) {
            connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;
          }
          if (!response.ok) {
            yield* Effect.promise(
              () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
            );
            return yield* new AcpMcpOverAcpError({
              message: `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
            });
          }
          const payloads = [...(yield* Stream.runCollect(responsePayloads(response, bridgeError)))];
          for (const payload of payloads) {
            if (generation === connection.generation) {
              connection.protocolVersion = protocolVersionOf(payload) ?? connection.protocolVersion;
            }
          }
          return payloads;
        }).pipe(Effect.mapError(bridgeError)),
      );
    });

  const send = (connection: Connection, message: unknown) =>
    Effect.suspend(() =>
      Effect.raceFirst(sendNow(connection, message), Deferred.await(callsStopped)),
    );

  const sendRequestScoped = Effect.fnUntraced(function* (
    request: AcpSchema.RequestScopedMcpMessage,
    notify?: NotifyMcp,
  ) {
    const { serverId, requestId, method, params } = request;
    if (serverId !== SERVER_ID) {
      return yield* new AcpMcpOverAcpError({
        code: -32002,
        message: `Unavailable ACP MCP server "${serverId}".`,
      });
    }
    if (request.toolCallId != null && request.sessionId == null) {
      return yield* new AcpMcpOverAcpError({
        code: -32602,
        message: "MCP toolCallId requires a sessionId.",
      });
    }
    const name = routingName(request);
    const operation = Effect.gen(function* () {
      if (yield* Deferred.isDone(disposed)) {
        return yield* Deferred.await(disposed);
      }
      const response = yield* post(
        { jsonrpc: "2.0", id: requestId, method, ...(params == null ? {} : { params }) },
        {
          "mcp-protocol-version": REQUEST_SCOPED_PROTOCOL_VERSION,
          "mcp-method": method,
          ...(name === undefined ? {} : { "mcp-name": name }),
        },
        transportError,
      );
      const reply = yield* responsePayloads(response, transportError).pipe(
        Stream.tap((payload) => {
          if (notify === undefined || !isMcpNotification(payload) || "id" in payload)
            return Effect.void;
          return notify({
            serverId,
            requestId,
            method: payload.method,
            ...(isMcpParams(payload.params) ? { params: payload.params } : {}),
          }).pipe(Effect.mapError(transportError));
        }),
        Stream.filter(
          (payload): payload is McpSchema.JsonRpcResponse =>
            isMcpResponse(payload) && payload.id === requestId,
        ),
        Stream.runHead,
      );
      if (Option.isNone(reply)) {
        return yield* new AcpMcpOverAcpError({
          message: response.ok
            ? "MCP server did not return a matching response."
            : `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
        });
      }
      let result = reply.value.result;
      if (method === "server/discover" && isMcpDiscoveryResult(result)) {
        result = {
          ...result,
          supportedVersions: result.supportedVersions.filter(
            (version) => version === REQUEST_SCOPED_PROTOCOL_VERSION,
          ),
        };
      }
      const outcome = "error" in reply.value ? { error: reply.value.error } : { result };
      if (isJson(outcome)) return outcome;
      return yield* new AcpMcpOverAcpError({ message: "MCP server returned an invalid response." });
    });
    return yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (activeRequests.has(requestId)) {
          return Effect.fail(
            new AcpMcpOverAcpError({ code: -32602, message: "MCP request ID is already in use." }),
          );
        }
        activeRequests.add(requestId);
        return Effect.void;
      }),
      () =>
        Effect.raceAllFirst([
          operation,
          Deferred.await(callsStopped).pipe(
            Effect.mapError(({ message }) => new AcpMcpOverAcpError({ code: -32800, message })),
          ),
          Deferred.await(disposed),
        ]),
      () => Effect.sync(() => activeRequests.delete(requestId)),
    );
  });

  const disconnect = Effect.fn("mcpOverAcpBridge.disconnect")(function* (
    request: AcpSchema.DisconnectMcpRequest,
  ): Effect.fn.Return<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError> {
    const connection = yield* connectionFor(request.connectionId);
    connections.delete(request.connectionId);
    yield* Effect.gen(function* () {
      // An in-flight initialize may still issue the session ID, so read it after negotiation.
      const sessionId = connection.sessionId;
      if (sessionId === null) return;
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchImplementation(options.endpoint, {
            method: "DELETE",
            signal,
            headers: {
              authorization: options.authorization,
              "mcp-session-id": sessionId,
              ...(connection.protocolVersion === null
                ? {}
                : { "mcp-protocol-version": connection.protocolVersion }),
            },
          }),
        catch: bridgeError,
      });
      if (!response.ok && response.status !== 404) {
        return yield* new AcpMcpOverAcpError({
          message: `T3 Code MCP endpoint rejected disconnect with HTTP ${response.status}.`,
        });
      }
      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
    }).pipe(
      (close) => untilNegotiated(connection, close),
      Effect.timeoutOrElse({
        duration: DISCONNECT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpMcpOverAcpError({
              message: "T3 Code MCP endpoint did not answer disconnect.",
            }),
          ),
      }),
      // Restore a session that failed to close, so a retry or dispose can close it.
      Effect.onError(() => Effect.sync(() => connections.set(request.connectionId, connection))),
    );
    return {};
  });

  return {
    connect: Effect.fn("mcpOverAcpBridge.connect")(function* (request) {
      if (request.serverId !== SERVER_ID) {
        return yield* new AcpMcpOverAcpError({
          message: `Unknown ACP MCP server "${request.serverId}".`,
        });
      }
      if (connections.size >= MAX_CONNECTIONS) {
        return yield* new AcpMcpOverAcpError({ message: "Too many MCP-over-ACP connections." });
      }
      const connectionId = yield* options.allocateConnectionId;
      connections.set(connectionId, {
        mutex: yield* Semaphore.make(1),
        sessionId: null,
        protocolVersion: null,
        generation: 0,
        nextRequestId: 0,
      });
      return { connectionId };
    }),
    message: Effect.fn("mcpOverAcpBridge.message")(function* (request, notify) {
      if ("serverId" in request) return yield* sendRequestScoped(request, notify);
      const connection = yield* connectionFor(request.connectionId);
      const id = ++connection.nextRequestId;
      const payloads = yield* send(connection, {
        jsonrpc: "2.0",
        id,
        method: request.method,
        ...(request.params == null ? {} : { params: request.params }),
      });
      const response = payloads.find((payload) => asEnvelope(payload)?.id === id);
      const envelope = asEnvelope(response);
      if (envelope === null) {
        return yield* new AcpMcpOverAcpError({
          message: "MCP server did not return a matching response.",
        });
      }
      if (envelope.error !== undefined) {
        return yield* new AcpMcpOverAcpError({ message: errorMessage(envelope.error) });
      }
      return (envelope.result ?? null) as AcpSchema.MessageMcpResponse;
    }),
    notification: Effect.fn("mcpOverAcpBridge.notification")(function* (request) {
      const connection = yield* connectionFor(request.connectionId);
      yield* send(connection, {
        jsonrpc: "2.0",
        method: request.method,
        ...(request.params == null ? {} : { params: request.params }),
      });
    }),
    disconnect,
    stopCalls: Effect.suspend(() => {
      const stopped = callsStopped;
      callsStopped = Deferred.makeUnsafe();
      return Deferred.fail(
        stopped,
        new AcpMcpOverAcpError({ message: "The MCP call was stopped." }),
      );
    }).pipe(Effect.asVoid),
    dispose: Deferred.fail(
      disposed,
      new AcpMcpOverAcpError({ code: -32002, message: "ACP MCP server closed." }),
    ).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(
            [...connections.keys()],
            (connectionId) => disconnect({ connectionId }).pipe(Effect.ignore),
            { concurrency: "unbounded", discard: true },
          ),
        ),
      ),
    ),
  };
});
