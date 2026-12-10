import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

export class CodexCliRpcError extends Schema.TaggedError<CodexCliRpcError>()("CodexCliRpcError", {
  method: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `Codex app server request "${this.method}" failed.`;
  }
}

export interface CodexCliServerMessage {
  readonly id?: unknown;
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexCliRpc {
  readonly request: <A>(
    method: string,
    params: unknown,
    result: Schema.Decoder<A>,
  ) => Effect.Effect<A, CodexCliRpcError>;
  readonly notify: (method: string) => Effect.Effect<void, CodexCliRpcError>;
}

export interface ConnectCodexCliRpcOptions {
  /** Observe-only hook for server requests and notifications; replies are never sent. */
  readonly onServerMessage?: (message: CodexCliServerMessage) => Effect.Effect<void>;
}

const Frame = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Unknown),
    method: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Unknown),
  }),
);
const decodeFrame = Schema.decodeUnknownOption(Frame);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const REQUEST_TIMEOUT = Duration.seconds(30);

/**
 * VENATOR's own connection to a Codex app server, open for as long as the caller's scope. It sends
 * its requests and reads their replies only. Requests from the server, which are approvals and
 * questions, are observed for auditing and never answered: the first answer wins across clients,
 * and approvals belong to the user.
 */
export const connectCodexCliRpc = Effect.fn("CodexCliRpc.connect")(function* (
  url: string,
  token: string,
  options?: ConnectCodexCliRpcOptions,
) {
  const socket = yield* Socket.makeWebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
    openTimeout: "2 seconds",
  }).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor));
  const reader = yield* socket.reader.pipe(
    Effect.mapError((cause) => new CodexCliRpcError({ method: "connect", cause })),
  );
  const writer = yield* socket.writer;
  const pending = new Map<number, Deferred.Deferred<unknown, CodexCliRpcError>>();
  const methods = new Map<number, string>();
  let nextId = 0;
  let closed = false;
  const decoder = new TextDecoder();

  yield* reader.pull.pipe(
    Effect.flatMap((frames) =>
      Effect.forEach(
        frames,
        (data) => {
          const frame = decodeFrame(typeof data === "string" ? data : decoder.decode(data));
          if (Option.isNone(frame)) return Effect.void;
          if (frame.value.method !== undefined) {
            if (options?.onServerMessage === undefined) return Effect.void;
            return options
              .onServerMessage({
                ...(frame.value.id === undefined ? {} : { id: frame.value.id }),
                method: frame.value.method,
                ...(frame.value.params === undefined ? {} : { params: frame.value.params }),
              })
              .pipe(Effect.ignore);
          }
          const id = frame.value.id;
          if (typeof id !== "number") return Effect.void;
          const reply = pending.get(id);
          if (reply === undefined) return Effect.void;
          return frame.value.error === undefined
            ? Deferred.succeed(reply, frame.value.result)
            : Deferred.fail(
                reply,
                new CodexCliRpcError({ method: methods.get(id)!, cause: frame.value.error }),
              );
        },
        { discard: true },
      ),
    ),
    Effect.forever,
    Effect.ignore,
    Effect.ensuring(
      Effect.suspend(() => {
        closed = true;
        return Effect.forEach(
          pending,
          ([id, reply]) => Deferred.fail(reply, new CodexCliRpcError({ method: methods.get(id)! })),
          { discard: true },
        );
      }),
    ),
    Effect.forkScoped,
  );

  const send = (method: string, message: unknown) =>
    writer
      .write(encodeJson(message))
      .pipe(Effect.mapError((cause) => new CodexCliRpcError({ method, cause })));

  const request: CodexCliRpc["request"] = (method, params, result) =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(new CodexCliRpcError({ method }));
      const id = ++nextId;
      const reply = Deferred.makeUnsafe<unknown, CodexCliRpcError>();
      pending.set(id, reply);
      methods.set(id, method);
      return send(method, { id, method, params }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(result)(value).pipe(
            Effect.mapError((cause) => new CodexCliRpcError({ method, cause })),
          ),
        ),
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () => Effect.fail(new CodexCliRpcError({ method })),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id);
            methods.delete(id);
          }),
        ),
      );
    });

  return {
    request,
    notify: (method) => send(method, { method }),
  } satisfies CodexCliRpc;
});
