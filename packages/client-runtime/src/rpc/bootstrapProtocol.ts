import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Latch from "effect/Latch";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as Socket from "effect/socket/Socket";

export const MAX_UNCLAIMED_BOOTSTRAP_FRAMES = 64;
const UNCLAIMED_BOOTSTRAP_TTL = Duration.seconds(3);

/**
 * A platform socket that may carry raw JSON-encoded RPC Request frames pre-sent
 * natively (e.g. `T3EarlySocket` on iOS) before the JS RPC client booted.
 */
export interface WebSocketWithBootstrapFrames extends Socket.WebSocketLike {
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string> | undefined;
}

export function bootstrapFramePayloadsOf(
  socket: Socket.WebSocketLike | undefined,
): ReadonlyArray<string> | undefined {
  if (
    socket !== undefined &&
    "sentBootstrapFramePayloads" in socket &&
    Array.isArray(socket.sentBootstrapFramePayloads)
  ) {
    return socket.sentBootstrapFramePayloads as ReadonlyArray<string>;
  }
  return undefined;
}

/**
 * Gates `Socket.reader.pull` on `readyLatch` so pre-buffered frames from an early native
 * socket are held until `RpcClient.Protocol.run` has registered its response handler.
 */
export function gateSocketReader(socket: Socket.Socket, readyLatch: Latch.Latch): Socket.Socket {
  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => ({
      upgrade: reader.upgrade,
      pull: Effect.andThen(readyLatch.await, reader.pull),
    })),
    writer: socket.writer,
  });
}

/**
 * Canonical JSON key for comparing an outgoing JS RPC Request payload against a
 * pre-sent native bootstrap Request payload regardless of key order or `undefined` fields.
 */
export function canonicalPayloadKey(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return value === undefined ? "null" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalPayloadKey(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: Array<string> = [];
  for (const key of keys) {
    const field = record[key];
    if (field === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalPayloadKey(field)}`);
  }
  return `{${entries.join(",")}}`;
}

type BootstrapEntryState = "unclaimed" | "adopted" | "abandoned";
type BootstrapServerFrame = RpcMessage.ResponseChunkEncoded | RpcMessage.ResponseExitEncoded;

interface BootstrapEntry {
  readonly bootId: string | number;
  readonly tag: string;
  readonly payloadKey: string;
  state: BootstrapEntryState;
  jsRequestId: string | number | undefined;
  readonly buffered: Array<BootstrapServerFrame>;
  draining: boolean;
  terminated: boolean;
}

function parseBootstrapRequestFrame(raw: string):
  | {
      readonly id: string | number;
      readonly tag: string;
      readonly payloadKey: string;
    }
  | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(parsed)) return undefined;
  const frame = parsed as Record<string, unknown>;
  if (
    frame._tag !== "Request" ||
    (typeof frame.id !== "string" && typeof frame.id !== "number") ||
    typeof frame.tag !== "string"
  ) {
    return undefined;
  }
  return {
    id: frame.id,
    tag: frame.tag,
    payloadKey: canonicalPayloadKey(frame.payload),
  };
}

export interface BootstrapProtocolAdapterOptions {
  readonly protocol: RpcClient.Protocol["Service"];
  readonly scope: Scope.Scope;
  readonly readerReadyLatch?: Latch.Latch | undefined;
  readonly awaitSocketCreated?: Effect.Effect<void> | undefined;
  readonly onReplayedFrame?: (() => void) | undefined;
  readonly maxBufferedFrames?: number | undefined;
  readonly unclaimedTtl?: Duration.Input | undefined;
}

export interface BootstrapProtocolAdapter {
  readonly protocol: RpcClient.Protocol["Service"];
  /** Registers raw JSON Request frames already sent natively before JS booted. */
  readonly registerSentFrames: (payloads: ReadonlyArray<string> | undefined) => void;
}

/**
 * Wraps an `RpcClient.Protocol` to adopt pre-sent native bootstrap RPC streams
 * (`"boot:config"`, `"boot:shell"`, `"boot:thread"`) without modifying `effect/rpc`.
 */
export const makeBootstrapProtocolAdapter = Effect.fnUntraced(function* (
  options: BootstrapProtocolAdapterOptions,
): Effect.fn.Return<BootstrapProtocolAdapter> {
  const inner = options.protocol;
  const maxBufferedFrames = options.maxBufferedFrames ?? MAX_UNCLAIMED_BOOTSTRAP_FRAMES;
  const unclaimedTtl = options.unclaimedTtl ?? UNCLAIMED_BOOTSTRAP_TTL;
  const byBootId = new Map<string | number, BootstrapEntry>();
  const entriesByTag = new Map<string, Array<BootstrapEntry>>();
  const byJsRequestId = new Map<string | number, BootstrapEntry>();
  const clientHandlers = new Map<
    number,
    (data: RpcMessage.FromServerEncoded) => Effect.Effect<void>
  >();
  const clientHandlerDeferreds = new Map<
    number,
    Deferred.Deferred<(data: RpcMessage.FromServerEncoded) => Effect.Effect<void>>
  >();
  const registered = Deferred.makeUnsafe<boolean>();
  let hasRegistered = false;

  const getHandlerDeferred = (clientId: number) => {
    let deferred = clientHandlerDeferreds.get(clientId);
    if (deferred === undefined) {
      deferred = Deferred.makeUnsafe();
      clientHandlerDeferreds.set(clientId, deferred);
    }
    return deferred;
  };

  const abandonEntry = Effect.fnUntraced(function* (entry: BootstrapEntry, clientId: number) {
    if (entry.state !== "unclaimed") return;
    entry.state = "abandoned";
    entry.buffered.length = 0;
    if (!entry.terminated) {
      yield* inner
        .send(clientId, { _tag: "Interrupt", requestId: entry.bootId })
        .pipe(Effect.ignore);
    }
  });

  const abandonAllUnclaimed = Effect.gen(function* () {
    const unclaimed = Array.from(byBootId.values()).filter((entry) => entry.state === "unclaimed");
    for (const entry of unclaimed) {
      yield* abandonEntry(entry, 0);
    }
  });

  yield* Deferred.await(registered).pipe(
    Effect.flatMap((hasEntries) =>
      hasEntries
        ? Effect.sleep(unclaimedTtl).pipe(Effect.andThen(abandonAllUnclaimed))
        : Effect.void,
    ),
    Effect.forkIn(options.scope),
  );

  const registerSentFrames = (payloads: ReadonlyArray<string> | undefined) => {
    if (hasRegistered) return;
    hasRegistered = true;
    if (payloads !== undefined) {
      for (const raw of payloads) {
        const parsed = parseBootstrapRequestFrame(raw);
        if (parsed === undefined || byBootId.has(parsed.id)) continue;
        const entry: BootstrapEntry = {
          bootId: parsed.id,
          tag: parsed.tag,
          payloadKey: parsed.payloadKey,
          state: "unclaimed",
          jsRequestId: undefined,
          buffered: [],
          draining: false,
          terminated: false,
        };
        byBootId.set(entry.bootId, entry);
        const forTag = entriesByTag.get(entry.tag);
        if (forTag === undefined) {
          entriesByTag.set(entry.tag, [entry]);
        } else {
          forTag.push(entry);
        }
      }
    }
    Deferred.doneUnsafe(registered, Exit.succeed(byBootId.size > 0));
  };

  const drainBuffered = Effect.fnUntraced(function* (
    entry: BootstrapEntry,
    onResponse: (data: RpcMessage.FromServerEncoded) => Effect.Effect<void>,
  ) {
    entry.draining = true;
    let replayedRemaining = entry.buffered.length;
    try {
      while (entry.buffered.length > 0 && entry.state === "adopted") {
        const next = entry.buffered.shift()!;
        const isReplayed = replayedRemaining > 0;
        if (isReplayed) replayedRemaining -= 1;
        const jsRequestId = entry.jsRequestId!;
        if (next._tag === "Exit") {
          byJsRequestId.delete(jsRequestId);
        }
        if (isReplayed) {
          options.onReplayedFrame?.();
        }
        yield* onResponse({ ...next, requestId: jsRequestId });
      }
    } finally {
      entry.draining = false;
    }
  });

  const handleInbound = Effect.fnUntraced(function* (
    clientId: number,
    response: RpcMessage.FromServerEncoded,
    onResponse: (data: RpcMessage.FromServerEncoded) => Effect.Effect<void>,
  ) {
    if (response._tag === "Defect" || response._tag === "ClientProtocolError") {
      for (const entry of byBootId.values()) {
        if (entry.state === "unclaimed") {
          entry.state = "abandoned";
          entry.buffered.length = 0;
        }
      }
      byJsRequestId.clear();
      return yield* onResponse(response);
    }
    if (response._tag !== "Chunk" && response._tag !== "Exit") {
      return yield* onResponse(response);
    }
    const entry = byBootId.get(response.requestId);
    if (entry === undefined) {
      return yield* onResponse(response);
    }
    if (response._tag === "Exit") {
      entry.terminated = true;
    }
    switch (entry.state) {
      case "unclaimed": {
        if (entry.buffered.length >= maxBufferedFrames) {
          yield* abandonEntry(entry, clientId);
          return;
        }
        entry.buffered.push(response);
        return;
      }
      case "adopted": {
        if (entry.draining) {
          entry.buffered.push(response);
          return;
        }
        const jsRequestId = entry.jsRequestId!;
        if (response._tag === "Exit") {
          byJsRequestId.delete(jsRequestId);
        }
        return yield* onResponse({ ...response, requestId: jsRequestId });
      }
      case "abandoned":
        return;
    }
  });

  const protocol: RpcClient.Protocol["Service"] = {
    ...inner,
    run: (clientId, onResponse) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          clientHandlers.set(clientId, onResponse);
          Deferred.doneUnsafe(getHandlerDeferred(clientId), Exit.succeed(onResponse));
          const runner = yield* Effect.forkChild(
            restore(
              inner.run(clientId, (response) => handleInbound(clientId, response, onResponse)),
            ),
            { startImmediately: true },
          );
          // `startImmediately: true` ran `inner.run` synchronously through registering `clientId`
          // before suspending, so opening the reader latch here cannot drop startup frames.
          options.readerReadyLatch?.openUnsafe();
          return yield* restore(Fiber.join(runner)).pipe(
            Effect.onExit(() =>
              Effect.sync(() => {
                clientHandlers.delete(clientId);
                clientHandlerDeferreds.delete(clientId);
              }),
            ),
          );
        }),
      ),
    send: (clientId, request, transferables) => {
      switch (request._tag) {
        case "Request":
          return Effect.gen(function* () {
            if (options.awaitSocketCreated !== undefined) {
              yield* options.awaitSocketCreated;
            }
            const candidates = entriesByTag.get(request.tag);
            const unclaimed = candidates?.filter((entry) => entry.state === "unclaimed");
            if (unclaimed !== undefined && unclaimed.length > 0) {
              const payloadKey = canonicalPayloadKey(request.payload);
              const matched = unclaimed.find((entry) => entry.payloadKey === payloadKey);
              if (matched !== undefined) {
                matched.state = "adopted";
                matched.jsRequestId = request.id;
                byJsRequestId.set(request.id, matched);
                if (matched.buffered.length > 0) {
                  const onResponse =
                    clientHandlers.get(clientId) ??
                    (yield* Deferred.await(getHandlerDeferred(clientId)));
                  yield* drainBuffered(matched, onResponse);
                }
                return;
              }
              for (const mismatched of unclaimed) {
                yield* abandonEntry(mismatched, clientId);
              }
            }
            return yield* inner.send(clientId, request, transferables);
          });
        case "Ack": {
          const adopted = byJsRequestId.get(request.requestId);
          if (adopted !== undefined) {
            return inner.send(clientId, { _tag: "Ack", requestId: adopted.bootId }, transferables);
          }
          return inner.send(clientId, request, transferables);
        }
        case "Interrupt": {
          const adopted = byJsRequestId.get(request.requestId);
          if (adopted !== undefined) {
            byJsRequestId.delete(request.requestId);
            adopted.state = "abandoned";
            adopted.buffered.length = 0;
            if (adopted.terminated) {
              return Effect.void;
            }
            return inner.send(
              clientId,
              { _tag: "Interrupt", requestId: adopted.bootId },
              transferables,
            );
          }
          return inner.send(clientId, request, transferables);
        }
        default:
          return inner.send(clientId, request, transferables);
      }
    },
  };

  return { protocol, registerSentFrames };
});
