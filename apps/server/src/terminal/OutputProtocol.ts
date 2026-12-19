import {
  ORCHESTRATION_V2_WS_METHODS,
  type TerminalAttachStreamEvent,
  type TerminalEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { SOCKET_BYTE_WINDOWED_STREAMS } from "@t3tools/shared/socketFrameParts";
import type * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Stream from "effect/Stream";
import type { RpcServer } from "effect/rpc";

const MAX_PENDING_CHUNKS = 16;
const MAX_BYTE_WINDOW_PENDING_CHUNKS = 8;
const MAX_PENDING_BYTES = 64 * 1024;
// Charge an envelope so tiny events cannot bypass the byte budget.
const EVENT_OVERHEAD = 128;
const isFull = (sizes: number[], bytes: boolean) =>
  sizes.length >= (bytes ? MAX_BYTE_WINDOW_PENDING_CHUNKS : MAX_PENDING_CHUNKS) ||
  sizes.reduce((total, size) => total + size, 0) >= MAX_PENDING_BYTES;
// Terminal output is small chunks, so its window also caps bytes (and stays 1-for-1 on Ack).
// The other streams window by count only: sizing a multi-MB thread snapshot would serialize it twice.
// One ACK round trip per chunk stalls sync on high-latency links.
const COUNT_WINDOWED_STREAMS: ReadonlySet<string> = new Set([
  WS_METHODS.subscribeServerConfig,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
]);

const byteLengthOf = (value: unknown) => (typeof value === "string" ? Buffer.byteLength(value) : 0);

// Charges every variable-size field a terminal event can carry, so the byte
// budgets below cannot be bypassed by a large payload in an uncharged field.
const queuedSize = (event: TerminalEvent | TerminalAttachStreamEvent) =>
  EVENT_OVERHEAD +
  ("threadId" in event ? byteLengthOf(event.threadId) + byteLengthOf(event.terminalId) : 0) +
  (event.type === "output"
    ? byteLengthOf(event.data)
    : event.type === "error"
      ? byteLengthOf(event.message)
      : event.type === "activity"
        ? byteLengthOf(event.label)
        : event.type === "cleared"
          ? byteLengthOf(event.pendingControlSequence)
          : "snapshot" in event
            ? byteLengthOf(event.snapshot.threadId) +
              byteLengthOf(event.snapshot.terminalId) +
              byteLengthOf(event.snapshot.history) +
              byteLengthOf(event.snapshot.cwd) +
              byteLengthOf(event.snapshot.worktreePath) +
              byteLengthOf(event.snapshot.label) +
              byteLengthOf(event.snapshot.sessionGeneration)
            : 0);

// Byte-windowed streams carry TerminalAttachStreamEvent, whose encoded form is the
// event itself, so charge it like the output queue does instead of serializing twice.
const chunkSize = (values: ReadonlyArray<unknown>) =>
  values.reduce<number>(
    (total, value) => total + queuedSize(value as TerminalAttachStreamEvent),
    EVENT_OVERHEAD,
  );

interface Window {
  readonly bytes: boolean;
  readonly sizes: number[];
}

export interface OutputWindowOptions {
  readonly ackWindow?: number;
}

export function withOutputWindow(
  protocol: RpcServer.Protocol["Service"],
  options?: OutputWindowOptions,
): RpcServer.Protocol["Service"] {
  // Keep at least two ack windows inside MAX_PENDING_CHUNKS so batching never stalls a stream.
  const ackWindow = Math.max(
    1,
    Math.min(Math.floor(options?.ackWindow ?? 1), Math.floor(MAX_PENDING_CHUNKS / 2)),
  );
  // RpcServer drops a disconnected client before its streams exit, so their Exit never
  // reaches send; departed clients are pruned when a window opens instead.
  const clients = new Map<number, Map<string, Window>>();
  let receive: Parameters<RpcServer.Protocol["Service"]["run"]>[0];
  const windowFor = (clientId: number, requestId: string) => clients.get(clientId)?.get(requestId);
  const openWindow = Effect.fnUntraced(function* (
    clientId: number,
    requestId: string,
    bytes: boolean,
  ) {
    const connected = yield* protocol.clientIds;
    for (const id of clients.keys()) if (!connected.has(id)) clients.delete(id);
    let windows = clients.get(clientId);
    if (!windows) clients.set(clientId, (windows = new Map()));
    let window = windows.get(requestId);
    if (!window) {
      window = { bytes, sizes: [] };
      windows.set(requestId, window);
    }
    return window;
  });
  return {
    ...protocol,
    run: (write) => {
      receive = write;
      return protocol.run((clientId, message) =>
        Effect.suspend(() => {
          if (message._tag === "Request") {
            const bytes = SOCKET_BYTE_WINDOWED_STREAMS.has(message.tag);
            if (bytes || COUNT_WINDOWED_STREAMS.has(message.tag)) {
              return openWindow(clientId, String(message.id), bytes).pipe(
                Effect.andThen(write(clientId, message)),
              );
            }
          } else if (message._tag === "Interrupt") {
            clients.get(clientId)?.delete(String(message.requestId));
          } else if (message._tag === "Ack") {
            const window = windowFor(clientId, String(message.requestId));
            if (window) {
              const wasFull = isFull(window.sizes, window.bytes);
              // Byte-windowed streams stay 1-for-1 on Ack so large chunks cannot over-credit the 64 KiB cap.
              window.sizes.splice(0, window.bytes ? 1 : ackWindow);
              if (!wasFull || isFull(window.sizes, window.bytes)) return Effect.void;
            }
          }
          return write(clientId, message);
        }),
      );
    },
    send: (clientId, response, transferables) =>
      Effect.suspend(() => {
        const send = protocol.send(clientId, response, transferables);
        if (response._tag === "Exit") {
          clients.get(clientId)?.delete(String(response.requestId));
        } else if (response._tag === "Chunk") {
          const requestId = String(response.requestId);
          const pushAndAck = (window: Window) => {
            window.sizes.push(window.bytes ? chunkSize(response.values) : 0);
            if (!isFull(window.sizes, window.bytes)) {
              return send.pipe(
                Effect.andThen(() =>
                  receive(clientId, {
                    _tag: "Ack",
                    requestId: response.requestId,
                  }),
                ),
              );
            }
            return send;
          };
          const window = windowFor(clientId, requestId);
          if (window) {
            return pushAndAck(window);
          }
          // When windowed Acks are negotiated, lazily count-window every stream so clients
          // can batch Acks uniformly without stalling on unwindowed 1-chunk streams.
          if (ackWindow > 1) {
            return openWindow(clientId, requestId, false).pipe(Effect.flatMap(pushAndAck));
          }
        }
        return send;
      }),
  };
}

const MAX_QUEUED_OUTPUT = 8 * 1024 * 1024;
// Output arriving within this window after an emission coalesces into one event, keeping
// idle keystroke echo immediate while cutting per-chunk JSON framing during bursts.
const OUTPUT_WINDOW_NANOS = 10_000_000n;

function coalesceBatch<A extends TerminalEvent | TerminalAttachStreamEvent>(
  batch: [A, ...A[]],
): Arr.NonEmptyReadonlyArray<A> {
  if (batch.length === 1) return batch;
  const coalesced: A[] = [];
  let index = 0;
  while (index < batch.length) {
    const first = batch[index]!;
    if (first.type !== "output") {
      coalesced.push(first);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < batch.length) {
      const candidate = batch[end]!;
      if (
        candidate.type !== "output" ||
        candidate.threadId !== first.threadId ||
        candidate.terminalId !== first.terminalId
      ) {
        break;
      }
      end += 1;
    }
    if (end === index + 1) {
      coalesced.push(first);
    } else {
      const chunks: string[] = [];
      let sequence = first.sequence;
      for (let cursor = index; cursor < end; cursor += 1) {
        const entry = batch[cursor]!;
        if (entry.type === "output") {
          chunks.push(entry.data);
          if (entry.sequence !== undefined) {
            sequence = entry.sequence;
          }
        }
      }
      coalesced.push({
        ...first,
        data: chunks.join(""),
        ...(sequence !== undefined ? { sequence } : {}),
      } as A);
    }
    index = end;
  }
  return coalesced as [A, ...A[]];
}

type Listener<A> = (event: A) => Effect.Effect<void>;
// Acquisition must register cleanup synchronously with installing the listener.
type Subscribe<A, E> = (
  listener: Listener<A>,
  registerCleanup: (stop: () => void) => void,
) => Effect.Effect<() => void, E>;

export function terminalOutputStream<A extends TerminalEvent | TerminalAttachStreamEvent, E>(
  subscribe: Subscribe<A, E>,
  resync?: Subscribe<A, E>,
  maxQueued = MAX_QUEUED_OUTPUT,
): Stream.Stream<A, E> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const ready = yield* Latch.make();
      let pending: Array<A | undefined> = [];
      let sizes: number[] = [];
      let head = 0;
      let queued = 0;
      // Pending events other than output; any of them flushes the window early.
      let lifecycle = 0;
      let deadline = 0n;
      let overflowed = false;
      let subscription = 0;
      let unsubscribe: (() => void) | null = null;
      const release = () => {
        subscription += 1;
        unsubscribe?.();
        unsubscribe = null;
        pending = [];
        sizes = [];
        head = 0;
        queued = 0;
        lifecycle = 0;
      };
      const urgent = () => lifecycle > 0 || queued >= MAX_PENDING_BYTES;
      yield* Effect.addFinalizer(() => Effect.sync(release));

      const listen = (from: Subscribe<A, E>) =>
        Effect.suspend(() => {
          const id = ++subscription;
          return from(
            (event) =>
              Effect.sync(() => {
                if (id !== subscription) return;
                const wasEmpty = head === pending.length;
                const size = queuedSize(event);
                pending.push(event);
                sizes.push(size);
                queued += size;
                if (event.type !== "output") lifecycle += 1;
                // A single snapshot must fit even when history fills the budget.
                if (queued - sizes[head]! > maxQueued) {
                  release();
                  overflowed = true;
                }
                // The current or next pull handles the pending output deadline.
                if (wasEmpty || overflowed || urgent()) ready.openUnsafe();
              }),
            (stop) => {
              // Overflow or cancellation may invalidate acquisition before registration.
              if (id === subscription) unsubscribe = stop;
              else stop();
            },
          ).pipe(
            Effect.asVoid,
            Effect.onError(() => Effect.sync(release)),
          );
        });

      const take = () => {
        const event = pending[head]!;
        pending[head] = undefined;
        head += 1;
        if (event.type !== "output") lifecycle -= 1;
        return event;
      };
      const takeBatch = (): Arr.NonEmptyReadonlyArray<A> => {
        let bytes = sizes[head]!;
        const batch: [A, ...A[]] = [take()];
        while (head < pending.length && bytes + sizes[head]! <= MAX_PENDING_BYTES) {
          bytes += sizes[head]!;
          batch.push(take());
        }
        queued -= bytes;
        if (head * 2 >= pending.length) {
          pending = pending.slice(head);
          sizes = sizes.slice(head);
          head = 0;
        }
        return coalesceBatch(batch);
      };

      const pull: Effect.Effect<Arr.NonEmptyReadonlyArray<A>, E | Cause.Done> = Effect.suspend(
        () => {
          if (overflowed) {
            overflowed = false;
            return resync ? listen(resync).pipe(Effect.andThen(pull)) : Cause.done();
          }
          ready.closeUnsafe();
          if (head === pending.length) return ready.await.pipe(Effect.andThen(pull));
          const now = clock.monotonicTimeNanosUnsafe();
          if (now >= deadline || urgent()) {
            deadline = now + OUTPUT_WINDOW_NANOS;
            return Effect.succeed(takeBatch());
          }
          return Effect.raceFirst(ready.await, Effect.sleep(Duration.nanos(deadline - now))).pipe(
            Effect.andThen(pull),
          );
        },
      );

      yield* listen(subscribe);
      return Stream.fromPull(Effect.succeed(pull));
    }),
  );
}
