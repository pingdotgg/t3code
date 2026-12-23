import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import { ComputerInputEvent } from "@t3tools/contracts/computer";
import { isExternalBrowserStreamId } from "@t3tools/contracts/externalBrowser";
import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
  SurfaceMediaConfig,
  type SurfaceMediaRecordType,
  SurfaceMediaStatus,
} from "@t3tools/contracts/surface";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentScopeRequired } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";

const MAX_CONTROL_QUEUE = 8;
const MAX_IMAGE_QUEUE = 1;
const MAX_INPUT_MESSAGE_BYTES = 16 * 1024;
const REVOKED_CLOSE_GRACE = "250 millis";
const STREAM_KEEPALIVE_INTERVAL = "15 seconds";
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const decodeInputEvent = Schema.decodeUnknownSync(Schema.fromJsonString(ComputerInputEvent));
const encodeMediaConfig = Schema.encodeSync(Schema.fromJsonString(SurfaceMediaConfig));
const encodeMediaStatus = Schema.encodeSync(Schema.fromJsonString(SurfaceMediaStatus));
const encodeMediaEnd = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ detail: Schema.String })),
);

export function encodeSurfaceMediaRecord(
  type: SurfaceMediaRecordType,
  generation: number,
  timestampUs: bigint,
  payload: Uint8Array,
): Uint8Array {
  const recordLength = SURFACE_MEDIA_ENVELOPE_META_BYTES + payload.byteLength;
  const frame = new Uint8Array(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, recordLength, false);
  view.setUint8(4, type);
  view.setUint32(5, generation >>> 0, false);
  view.setBigUint64(9, timestampUs < 0n ? 0n : timestampUs, false);
  frame.set(payload, SURFACE_MEDIA_ENVELOPE_HEADER_BYTES);
  return frame;
}

const nowUs = () => BigInt(Math.round(performance.now() * 1000));

interface SubscriberState {
  readonly controlQueue: Queue.Queue<Uint8Array>;
  readonly imageQueue: Queue.Queue<Uint8Array>;
}

interface StreamSlot {
  generation: number;
  lastConfigJson: string | null;
  lastConfig: Uint8Array | null;
  lastImage: Uint8Array | null;
  lastStatusJson: string | null;
  lastStatus: Uint8Array | null;
  readonly subscribers: Set<SubscriberState>;
  readonly onSubscriberCountChanged: Set<(count: number) => void>;
  inputHandler: ((event: ComputerInputEvent) => Effect.Effect<void>) | null;
}

const makeSlot = (): StreamSlot => ({
  generation: 1,
  lastConfigJson: null,
  lastConfig: null,
  lastImage: null,
  lastStatusJson: null,
  lastStatus: null,
  subscribers: new Set(),
  onSubscriberCountChanged: new Set(),
  inputHandler: null,
});

/**
 * Dedicated binary media streaming hub for Computer Use.
 * Keeps continuous image frames completely off the main `/ws` RPC transport.
 */
export class SurfaceMediaHub extends Context.Service<
  SurfaceMediaHub,
  {
    readonly publishConfig: (streamId: string, config: SurfaceMediaConfig) => Effect.Effect<number>;
    readonly publishImageFrame: (
      streamId: string,
      config: SurfaceMediaConfig,
      bytes: Uint8Array,
      timestampUs?: bigint,
    ) => Effect.Effect<void>;
    readonly publishStatus: (streamId: string, status: SurfaceMediaStatus) => Effect.Effect<void>;
    readonly endStream: (streamId: string, detail?: string) => Effect.Effect<void>;
    readonly subscriberCount: (streamId: string) => Effect.Effect<number>;
    readonly onSubscribers: (
      streamId: string,
      listener: (count: number) => void,
    ) => Effect.Effect<() => void>;
    readonly registerInputHandler: (
      streamId: string,
      handler: (event: ComputerInputEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
    readonly dispatchInput: (streamId: string, event: ComputerInputEvent) => Effect.Effect<boolean>;
    readonly subscribe: (streamId: string) => Stream.Stream<Uint8Array>;
  }
>()("t3/surface/SurfaceMediaHub") {}

export const make = Effect.fn("SurfaceMediaHub.make")(function* () {
  yield* Effect.void;
  const slots = new Map<string, StreamSlot>();

  const getOrCreateSlot = (streamId: string): StreamSlot => {
    let slot = slots.get(streamId);
    if (slot === undefined) {
      slot = makeSlot();
      slots.set(streamId, slot);
    }
    return slot;
  };

  const broadcast = (slot: StreamSlot, packet: Uint8Array, channel: "control" | "image") =>
    Effect.suspend(() => {
      if (slot.subscribers.size === 0) return Effect.void;
      return Effect.forEach(
        Array.from(slot.subscribers),
        (sub) => Queue.offer(channel === "image" ? sub.imageQueue : sub.controlQueue, packet),
        { discard: true },
      );
    });

  const notifySubscribers = (slot: StreamSlot) => {
    const count = slot.subscribers.size;
    for (const listener of slot.onSubscriberCountChanged) {
      try {
        listener(count);
      } catch {
        // Subscriber listeners are best-effort signals.
      }
    }
  };

  const maybeCleanupSlot = (streamId: string, slot: StreamSlot) => {
    if (
      slot.subscribers.size === 0 &&
      slot.onSubscriberCountChanged.size === 0 &&
      slot.inputHandler === null &&
      slot.lastConfig === null
    ) {
      slots.delete(streamId);
    }
  };

  return SurfaceMediaHub.of({
    publishConfig: Effect.fn("SurfaceMediaHub.publishConfig")(function* (streamId, config) {
      const slot = getOrCreateSlot(streamId);
      const configJson = encodeMediaConfig(config);
      if (slot.lastConfigJson === configJson && slot.lastConfig !== null) {
        return slot.generation;
      }
      slot.generation += 1;
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.config,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(configJson),
      );
      slot.lastConfigJson = configJson;
      slot.lastConfig = packet;
      slot.lastImage = null;
      yield* broadcast(slot, packet, "control");
      return slot.generation;
    }),

    publishImageFrame: Effect.fn("SurfaceMediaHub.publishImageFrame")(
      function* (streamId, config, bytes, timestampUs) {
        const slot = getOrCreateSlot(streamId);
        const configJson = encodeMediaConfig(config);
        if (slot.lastConfigJson !== configJson || slot.lastConfig === null) {
          slot.generation += 1;
          const configPacket = encodeSurfaceMediaRecord(
            SURFACE_MEDIA_RECORD_TYPE.config,
            slot.generation,
            nowUs(),
            TEXT_ENCODER.encode(configJson),
          );
          slot.lastConfigJson = configJson;
          slot.lastConfig = configPacket;
          yield* broadcast(slot, configPacket, "control");
        }
        const framePacket = encodeSurfaceMediaRecord(
          SURFACE_MEDIA_RECORD_TYPE.image,
          slot.generation,
          timestampUs ?? nowUs(),
          bytes,
        );
        slot.lastImage = framePacket;
        yield* broadcast(slot, framePacket, "image");
      },
    ),

    publishStatus: Effect.fn("SurfaceMediaHub.publishStatus")(function* (streamId, status) {
      const slot = getOrCreateSlot(streamId);
      const statusJson = encodeMediaStatus(status);
      if (slot.lastStatusJson === statusJson && slot.lastStatus !== null) {
        return;
      }
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.status,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(statusJson),
      );
      slot.lastStatusJson = statusJson;
      slot.lastStatus = packet;
      yield* broadcast(slot, packet, "control");
    }),

    endStream: Effect.fn("SurfaceMediaHub.endStream")(function* (streamId, detail) {
      const slot = slots.get(streamId);
      if (slot === undefined) return;
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.end,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(encodeMediaEnd({ detail: detail ?? "Stream ended." })),
      );
      slot.lastConfigJson = null;
      slot.lastConfig = null;
      slot.lastImage = null;
      slot.lastStatusJson = null;
      slot.lastStatus = null;
      yield* broadcast(slot, packet, "control");
      maybeCleanupSlot(streamId, slot);
    }),

    subscriberCount: Effect.fn("SurfaceMediaHub.subscriberCount")(function* (streamId) {
      yield* Effect.void;
      return slots.get(streamId)?.subscribers.size ?? 0;
    }),

    onSubscribers: Effect.fn("SurfaceMediaHub.onSubscribers")(function* (streamId, listener) {
      yield* Effect.void;
      const slot = getOrCreateSlot(streamId);
      slot.onSubscriberCountChanged.add(listener);
      return () => {
        slot.onSubscriberCountChanged.delete(listener);
        maybeCleanupSlot(streamId, slot);
      };
    }),

    registerInputHandler: Effect.fn("SurfaceMediaHub.registerInputHandler")(
      function* (streamId, handler) {
        yield* Effect.void;
        const slot = getOrCreateSlot(streamId);
        slot.inputHandler = handler;
        return () => {
          if (slot.inputHandler === handler) {
            slot.inputHandler = null;
          }
          maybeCleanupSlot(streamId, slot);
        };
      },
    ),

    dispatchInput: Effect.fn("SurfaceMediaHub.dispatchInput")(function* (streamId, event) {
      const slot = slots.get(streamId);
      if (slot?.inputHandler === null || slot === undefined) return false;
      yield* slot.inputHandler(event);
      return true;
    }),

    subscribe: (streamId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Separate queues keep image backpressure at 1 latest frame without dropping status/end records.
          const controlQueue = yield* Queue.sliding<Uint8Array>(MAX_CONTROL_QUEUE);
          const imageQueue = yield* Queue.sliding<Uint8Array>(MAX_IMAGE_QUEUE);
          const slot = getOrCreateSlot(streamId);
          const subscriber: SubscriberState = { controlQueue, imageQueue };
          const initialPackets: Uint8Array[] = [];
          if (slot.lastConfig !== null) initialPackets.push(slot.lastConfig);
          if (slot.lastImage !== null) initialPackets.push(slot.lastImage);
          if (slot.lastStatus !== null) initialPackets.push(slot.lastStatus);

          slot.subscribers.add(subscriber);
          notifySubscribers(slot);

          // Periodically resend status so relays and tunnels do not close idle static streams.
          const keepalive = Stream.fromEffect(
            Effect.sleep(STREAM_KEEPALIVE_INTERVAL).pipe(
              Effect.andThen(
                Effect.sync(
                  () =>
                    slot.lastStatus ??
                    encodeSurfaceMediaRecord(
                      SURFACE_MEDIA_RECORD_TYPE.status,
                      slot.generation,
                      nowUs(),
                      TEXT_ENCODER.encode(encodeMediaStatus({ state: "idle" })),
                    ),
                ),
              ),
            ),
          ).pipe(Stream.forever);

          const live = Stream.merge(
            Stream.fromQueue(controlQueue),
            Stream.merge(Stream.fromQueue(imageQueue), keepalive, { haltStrategy: "left" }),
            { haltStrategy: "left" },
          );

          return Stream.concat(Stream.fromIterable(initialPackets), live).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                slot.subscribers.delete(subscriber);
                notifySubscribers(slot);
                maybeCleanupSlot(streamId, slot);
              }).pipe(
                Effect.andThen(Queue.shutdown(controlQueue)),
                Effect.andThen(Queue.shutdown(imageQueue)),
              ),
            ),
          );
        }),
      ),
  });
});

export const layer = Layer.effect(SurfaceMediaHub, make());

export const surfaceMediaRoutesLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const hub = yield* SurfaceMediaHub;

    yield* router.add(
      "GET",
      "/api/surface-media/stream",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
        const sessions = yield* SessionStore.SessionStore;
        const url = requestUrl(request);
        const streamId = Option.isSome(url)
          ? url.value.searchParams.get("streamId")?.trim()
          : undefined;
        if (!streamId) {
          return HttpServerResponse.text("Missing streamId query parameter.", { status: 400 });
        }
        // Watching the user's own browser takes what reading its tabs and driving it take.
        if (
          isExternalBrowserStreamId(streamId) &&
          !session.scopes.includes(AuthPreviewOperateScope)
        ) {
          return yield* failEnvironmentScopeRequired(AuthPreviewOperateScope);
        }
        const revoked = sessions.awaitInvalidation(session.sessionId).pipe(Effect.ignore);
        return HttpServerResponse.stream(
          hub.subscribe(streamId).pipe(Stream.interruptWhen(revoked)),
          {
            status: 200,
            contentType: "application/octet-stream",
            headers: {
              "cache-control": "no-store, no-transform",
              "x-accel-buffering": "no",
              "x-content-type-options": "nosniff",
            },
          },
        );
      }),
    );

    yield* router.add(
      "GET",
      "/api/surface-media/input",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* authenticateMediaRequest(AuthOrchestrationOperateScope);
        const sessions = yield* SessionStore.SessionStore;
        const url = requestUrl(request);
        const streamId = Option.isSome(url)
          ? url.value.searchParams.get("streamId")?.trim()
          : undefined;
        if (!streamId) {
          return HttpServerResponse.text("Missing streamId query parameter.", { status: 400 });
        }
        if (request.headers.upgrade?.toLowerCase() !== "websocket") {
          return HttpServerResponse.text("Expected WebSocket upgrade.", { status: 426 });
        }
        const incoming = NodeHttpServerRequest.toIncomingMessage(request);
        const transport = incoming.socket;
        const socket = yield* request.upgrade;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            const handleChunk = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
              const byteLen =
                typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
              if (byteLen > MAX_INPUT_MESSAGE_BYTES) return;
              const raw = typeof chunk === "string" ? chunk : TEXT_DECODER.decode(chunk);
              const event = yield* Effect.try({
                try: () => decodeInputEvent(raw),
                catch: () => "invalid" as const,
              }).pipe(Effect.option);
              if (Option.isSome(event)) {
                yield* hub.dispatchInput(streamId, event.value).pipe(Effect.ignore);
              }
            });
            const receiveLoop = reader.pull.pipe(
              Effect.flatMap((chunks) => Effect.forEach(chunks, handleChunk, { discard: true })),
              Effect.forever,
              Effect.ignore,
            );

            // Keep socket.reader's scope alive through CloseEvent(4401) so interrupting receiveLoop
            // does not prematurely close the WebSocket with 1001 before transmitting 4401.
            const outcome = yield* Effect.raceFirst(
              receiveLoop.pipe(Effect.as("closed" as const)),
              sessions
                .awaitInvalidation(session.sessionId)
                .pipe(Effect.ignore, Effect.as("revoked" as const)),
            );
            if (outcome === "revoked") {
              yield* socket.writer.pipe(
                Effect.flatMap((writer) =>
                  writer.write(new Socket.CloseEvent(4401, "session revoked")),
                ),
                Effect.ignore,
              );
              yield* Effect.sleep(REVOKED_CLOSE_GRACE);
              transport.destroy();
            }
          }),
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);
