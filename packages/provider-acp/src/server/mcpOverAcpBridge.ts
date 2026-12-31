// oxlint-disable effecttsgo/global-json-in-effect -- serializes an opaque MCP message for the HTTP body; no schema describes it
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { readJsonRpcErrorResponse, responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";

const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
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

const JsonRpcError = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Json),
});

export class AcpMcpOverAcpError extends Schema.TaggedError<AcpMcpOverAcpError>()(
  "AcpMcpOverAcpError",
  {
    message: Schema.String,
    /** The JSON-RPC error the MCP server answered with, when it answered. */
    rpcError: Schema.optional(JsonRpcError),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const decodeRpcError = Schema.decodeUnknownOption(JsonRpcError);

const isAcpMcpOverAcpError = Schema.is(AcpMcpOverAcpError);

const bridgeError = (cause: unknown): AcpMcpOverAcpError =>
  isAcpMcpOverAcpError(cause)
    ? cause
    : new AcpMcpOverAcpError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const asEnvelope = (value: unknown): JsonRpcEnvelope | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : null;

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

function rpcBridgeError(error: unknown, cause: unknown): AcpMcpOverAcpError {
  const rpcError = Option.getOrUndefined(decodeRpcError(error));
  return new AcpMcpOverAcpError({
    message: errorMessage(error),
    ...(rpcError === undefined ? {} : { rpcError }),
    cause,
  });
}

export const toAcpRequestError = (error: AcpMcpOverAcpError): EffectAcpErrors.AcpRequestError =>
  new EffectAcpErrors.AcpRequestError({
    code: error.rpcError?.code ?? -32603,
    errorMessage: error.message,
    ...(error.rpcError?.data !== undefined ? { data: error.rpcError.data } : {}),
    cause: error,
  });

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
  let callsStopped = yield* Deferred.make<void>();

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
          const body = JSON.stringify(message);
          if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES) {
            return yield* new AcpMcpOverAcpError({
              message: "MCP-over-ACP message exceeds 8 MiB.",
            });
          }
          const response = yield* Effect.tryPromise({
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
                  ...(connection.sessionId === null
                    ? {}
                    : { "mcp-session-id": connection.sessionId }),
                  ...(connection.protocolVersion === null
                    ? {}
                    : { "mcp-protocol-version": connection.protocolVersion }),
                },
                body,
              }),
            catch: bridgeError,
          });
          if (generation === connection.generation) {
            connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;
          }
          if (!response.ok) {
            const errorEnvelope = yield* readJsonRpcErrorResponse(response);
            return yield* errorEnvelope !== null
              ? rpcBridgeError(errorEnvelope.error, errorEnvelope)
              : new AcpMcpOverAcpError({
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

  const send = (
    connection: Connection,
    message: unknown,
  ): Effect.Effect<ReadonlyArray<unknown>, AcpMcpOverAcpError> =>
    Effect.suspend(() =>
      Effect.raceFirst(
        sendNow(connection, message),
        Deferred.await(callsStopped).pipe(
          Effect.andThen(
            Effect.fail(new AcpMcpOverAcpError({ message: "The MCP call was stopped." })),
          ),
        ),
      ),
    );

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
      if (request.serverId !== "t3-code") {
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
    message: Effect.fn("mcpOverAcpBridge.message")(function* (request) {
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
        return yield* rpcBridgeError(envelope.error, envelope);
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
      return Deferred.succeed(stopped, undefined);
    }).pipe(Effect.asVoid),
    dispose: Effect.suspend(() =>
      Effect.forEach(
        [...connections.keys()],
        (connectionId) => disconnect({ connectionId }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  };
});
