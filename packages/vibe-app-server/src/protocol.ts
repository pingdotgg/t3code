import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as VibeError from "./errors.ts";

// Leave room for large history pages and base64-encoded user attachments.
const MAX_RPC_FRAME_CHARS = 192 * 1024 * 1024;

/**
 * vibe-app-server speaks JSON-RPC 2.0 over stdio, one compact JSON message per
 * line (newline-delimited), with camelCase fields (pydantic `to_camel` aliases).
 */

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly result: unknown;
}

export interface JsonRpcFailure {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly error: {
    readonly code: string | number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export const isJsonRpcRequest = (message: JsonRpcMessage): message is JsonRpcRequest =>
  "method" in message && "id" in message;

const isJsonRpcNotification = (message: JsonRpcMessage): message is JsonRpcNotification =>
  "method" in message && !("id" in message);

const isJsonRpcSuccess = (message: JsonRpcMessage): message is JsonRpcSuccess =>
  "result" in message;

const isJsonRpcFailure = (message: JsonRpcMessage): message is JsonRpcFailure => "error" in message;

export interface VibeAppServerProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly maxFrameChars?: number;
  readonly onRequest?: (
    request: JsonRpcRequest,
  ) => Effect.Effect<unknown, VibeError.VibeAppServerError>;
  readonly onNotification?: (
    notification: JsonRpcNotification,
  ) => Effect.Effect<void, VibeError.VibeAppServerError>;
  readonly processExit?: Effect.Effect<VibeError.VibeAppServerError>;
}

export interface VibeAppServerProtocol {
  readonly request: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<unknown, VibeError.VibeAppServerError>;
  readonly notify: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<void, VibeError.VibeAppServerError>;
  readonly awaitTermination: Effect.Effect<never, VibeError.VibeAppServerError>;
}

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isRequestError = Schema.is(VibeError.VibeAppServerRequestError);

const rpcVersion = Schema.Literal("2.0");
const rpcId = Schema.Union([Schema.Number, Schema.String]);
const isRpcId = Schema.is(rpcId);
const decodeRpcMessageSchema = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      jsonrpc: rpcVersion,
      method: Schema.String,
      id: rpcId,
      params: Schema.optionalKey(Schema.Unknown),
    }),
    Schema.Struct({
      jsonrpc: rpcVersion,
      method: Schema.String,
      id: Schema.optionalKey(Schema.Never),
      params: Schema.optionalKey(Schema.Unknown),
    }),
    Schema.Struct({
      jsonrpc: rpcVersion,
      id: rpcId,
      result: Schema.Unknown,
      error: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      jsonrpc: rpcVersion,
      id: rpcId,
      result: Schema.optionalKey(Schema.Never),
      error: Schema.Struct({
        code: Schema.Union([Schema.Number, Schema.String]),
        message: Schema.String,
        data: Schema.optionalKey(Schema.Unknown),
      }),
    }),
  ]),
);

const decodeRpcMessage = (raw: Record<string, unknown> | undefined) =>
  raw &&
  isRpcId(raw["id"]) &&
  !Object.hasOwn(raw, "method") &&
  !Object.hasOwn(raw, "result") &&
  !Object.hasOwn(raw, "error")
    ? Option.none()
    : decodeRpcMessageSchema(raw);

function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export const parseJsonRpcLine = (line: string): JsonRpcMessage | undefined =>
  Option.getOrUndefined(decodeRpcMessage(parseLine(line)));

export const makeVibeAppServerProtocol = Effect.fn("@t3tools/vibe-app-server/protocol.make")(
  function* (
    options: VibeAppServerProtocolOptions,
  ): Effect.fn.Return<VibeAppServerProtocol, never, Scope.Scope> {
    const pending = new Map<
      string | number,
      Deferred.Deferred<unknown, VibeError.VibeAppServerError>
    >();
    const outgoing = yield* Queue.unbounded<string>();
    const termination = yield* Deferred.make<never, VibeError.VibeAppServerError>();
    let terminated: VibeError.VibeAppServerError | undefined;
    let nextId = 1;

    const terminatedRequest = (method: string, error: VibeError.VibeAppServerError) =>
      new VibeError.VibeAppServerRequestError({
        method,
        code: "terminated",
        detail: "The Vibe app-server connection ended.",
        cause: error,
      });

    const enqueueOutgoing = (
      message: Record<string, unknown>,
    ): Effect.Effect<void, VibeError.VibeAppServerError> =>
      encodeJson(message).pipe(
        Effect.mapError(
          (error) =>
            new VibeError.VibeAppServerProtocolError({
              detail: `Failed to encode outgoing message: ${error.message}`,
              cause: error,
            }),
        ),
        Effect.flatMap((raw) =>
          Effect.suspend(() => {
            if (terminated)
              return Effect.fail(terminatedRequest(String(message["method"] ?? ""), terminated));
            Queue.offerUnsafe(outgoing, `${raw}\n`);
            return Effect.void;
          }),
        ),
      );

    const failTermination = (error: VibeError.VibeAppServerError) =>
      Effect.suspend(() => {
        if (terminated) return Effect.void;
        terminated = error;
        return Deferred.fail(termination, error).pipe(
          Effect.andThen(Queue.shutdown(outgoing)),
          Effect.asVoid,
        );
      }).pipe(Effect.uninterruptible);

    if (options.processExit) {
      yield* options.processExit.pipe(Effect.flatMap(failTermination), Effect.forkScoped);
    }

    const dispatch = (
      message: JsonRpcMessage,
    ): Effect.Effect<void, VibeError.VibeAppServerError> => {
      if (isJsonRpcSuccess(message) || isJsonRpcFailure(message)) {
        const deferred = pending.get(message.id);
        if (deferred === undefined) return Effect.void;
        pending.delete(message.id);
        return isJsonRpcSuccess(message)
          ? Effect.asVoid(Deferred.succeed(deferred, message.result))
          : Effect.asVoid(
              Deferred.fail(
                deferred,
                new VibeError.VibeAppServerRequestError({
                  method: "",
                  code: String(message.error.code).slice(0, 64),
                  detail: "Vibe rejected the request.",
                  cause: message.error,
                }),
              ),
            );
      }
      if (isJsonRpcRequest(message)) {
        const answer: Effect.Effect<Record<string, unknown>> =
          options.onRequest === undefined
            ? Effect.succeed({
                error: { code: "method_not_found", message: `Method not found: ${message.method}` },
              })
            : options.onRequest(message).pipe(
                Effect.map((result) => ({ result })),
                Effect.catchCause((cause) => {
                  const squashed: unknown = Cause.squash(cause);
                  const error = isRequestError(squashed) ? squashed : undefined;
                  return Effect.succeed({
                    error: {
                      code: error !== undefined ? String(error.code) : "internal_error",
                      message: error?.detail ?? "Could not handle the Vibe app-server request.",
                    },
                  });
                }),
              );
        return Effect.flatMap(answer, (response) =>
          enqueueOutgoing({ jsonrpc: "2.0", id: message.id, ...response }),
        );
      }
      if (isJsonRpcNotification(message)) {
        return options.onNotification?.(message).pipe(Effect.ignore) ?? Effect.void;
      }
      return Effect.void;
    };

    // Partial lines survive chunk boundaries: remainder lives outside the per-chunk callback.
    let remainder = "";
    const maxFrameChars = options.maxFrameChars ?? MAX_RPC_FRAME_CHARS;
    yield* options.stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          let start = 0;
          while (start < chunk.length) {
            const newline = chunk.indexOf("\n", start);
            const end = newline === -1 ? chunk.length : newline;
            if (remainder.length + end - start > maxFrameChars) {
              remainder = "";
              const error = new VibeError.VibeAppServerProtocolError({
                detail: "Vibe app-server response exceeded the frame size limit.",
              });
              yield* failTermination(error);
              return yield* error;
            }
            remainder += chunk.slice(start, end);
            if (newline === -1) break;
            const line = remainder.replace(/\r$/, "");
            remainder = "";
            start = newline + 1;
            if (line.trim().length === 0) continue;
            const raw = parseLine(line);
            if (!raw) continue;
            const message = decodeRpcMessage(raw);
            if (Option.isSome(message)) {
              yield* Effect.catchCause(
                Effect.suspend(() => dispatch(message.value)),
                () => Effect.logWarning("vibe-app-server dispatch failed"),
              );
            } else if (isRpcId(raw["id"]) && !Object.hasOwn(raw, "method")) {
              const deferred = pending.get(raw["id"]);
              if (deferred) {
                yield* Deferred.fail(
                  deferred,
                  new VibeError.VibeAppServerProtocolError({ detail: "Invalid JSON-RPC response" }),
                );
              }
            }
          }
        }),
      ),
      Effect.onExit((exit) =>
        failTermination(
          new VibeError.VibeAppServerProtocolError({
            detail:
              exit._tag === "Failure"
                ? "vibe-app-server stdio failed"
                : "vibe-app-server stdio ended",
            ...(exit._tag === "Failure" ? { cause: exit.cause } : {}),
          }),
        ),
      ),
      Effect.forkScoped,
    );

    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(options.stdio.stdout()),
      Effect.onExit((exit) =>
        exit._tag === "Failure"
          ? failTermination(
              new VibeError.VibeAppServerProtocolError({
                detail: "vibe-app-server stdin write failed",
                cause: exit.cause,
              }),
            )
          : Effect.void,
      ),
      Effect.forkScoped,
    );

    const request = Effect.fn("@t3tools/vibe-app-server/protocol.request")(function* (
      method: string,
      params?: unknown,
    ) {
      const id = nextId++;
      const deferred = yield* Deferred.make<unknown, VibeError.VibeAppServerError>();
      // Race the response against termination so a dead server cannot suspend callers forever.
      return yield* Effect.gen(function* () {
        pending.set(id, deferred);
        yield* enqueueOutgoing({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
        return yield* Effect.mapError(
          Effect.raceFirst(
            Deferred.await(deferred),
            Deferred.await(termination).pipe(
              Effect.mapError((error) => terminatedRequest(method, error)),
            ),
          ),
          (error) =>
            isRequestError(error) && error.method.length === 0
              ? new VibeError.VibeAppServerRequestError({
                  method,
                  code: error.code,
                  detail: error.detail,
                  ...(error.cause !== undefined ? { cause: error.cause } : {}),
                })
              : error,
        );
      }).pipe(Effect.ensuring(Effect.sync(() => void pending.delete(id))));
    });

    const notify = (method: string, params?: unknown) =>
      enqueueOutgoing({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });

    return {
      request,
      notify,
      awaitTermination: Deferred.await(termination),
    };
  },
);
