import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  LiveStreamBufferError,
  makeLiveStreamBudget,
  type RetainedLiveItem,
} from "./LiveStreamBudget.ts";

const COALESCE_WINDOW_MS = 50;
const MAX_PENDING_UPDATES = 512;
const MAX_TRACKED_FLUSH_KEYS = 512;

type ThreadLiveEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;
export type ThreadLiveInput = ThreadLiveEvent | { readonly kind: "synchronized" };

function coalescibleUpdateKey(input: ThreadLiveEvent): string | null {
  const { event } = input;
  const prefix = `${event.threadId}\u0000${event.runId ?? ""}\u0000${event.type}`;
  if (event.type === "message.updated") {
    return event.payload.role === "assistant" && event.payload.streaming
      ? `${prefix}\u0000${event.payload.id}`
      : null;
  }
  if (event.type !== "turn-item.updated" || event.payload.status !== "running") return null;
  switch (event.payload.type) {
    case "assistant_message":
    case "reasoning":
      if (!event.payload.streaming) return null;
      break;
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
    case "dynamic_tool":
      break;
    default:
      return null;
  }
  return `${prefix}\u0000${event.payload.type}\u0000${event.payload.id}`;
}

// These events replace whole entities. Keep each survivor at its original
// position/sequence so a resume cursor cannot skip an unrelated earlier update.
export function coalesceLiveUpdatedEvents(
  events: ReadonlyArray<ThreadLiveEvent>,
): ReadonlyArray<ThreadLiveEvent> {
  const latestUpdates = new Map<string, number>();
  const superseded = new Set<number>();
  const pendingKeys = new Map<ThreadLiveEvent["event"]["type"], string>();

  for (const [index, event] of events.entries()) {
    const key = coalescibleUpdateKey(event);
    if (key === null) {
      latestUpdates.clear();
      pendingKeys.clear();
      continue;
    }
    // Both entity families use insertion order; partial timelines also reject
    // unseen items below their watermark. Keep identity switches within each
    // family, while allowing paired message/item updates to coalesce.
    const pendingKey = pendingKeys.get(event.event.type);
    if (pendingKey !== undefined && pendingKey !== key) latestUpdates.clear();
    pendingKeys.set(event.event.type, key);
    const previous = latestUpdates.get(key);
    if (previous !== undefined) superseded.add(previous);
    latestUpdates.set(key, index);
  }
  return events.filter((_, index) => !superseded.has(index));
}

export const makeThreadLiveEventCoalescer = Effect.fn(
  "ThreadLiveEventCoalescer.makeThreadLiveEventCoalescer",
)(function* <E = never>(options?: {
  readonly maxItems?: number;
  readonly maxSerializedBytes?: number;
}) {
  const coalescerScope = yield* Effect.scope;
  const budget = yield* makeLiveStreamBudget(options);
  const cleanupComplete = yield* Deferred.make<void>();
  const output = yield* Queue.unbounded<
    RetainedLiveItem<ThreadLiveInput>,
    E | LiveStreamBufferError | Cause.Done
  >();
  const mutex = yield* Semaphore.make(1);
  const pendingUpdates = new Set<RetainedLiveItem<ThreadLiveEvent>>();
  const latestUpdates = new Map<string, RetainedLiveItem<ThreadLiveEvent>>();
  const pendingKeys = new Map<ThreadLiveEvent["event"]["type"], string>();
  const lastFlushAtByKey = new Map<string, number>();
  let windowGeneration = 0;
  let windowFiber: Fiber.Fiber<void, never> | null = null;
  let closed = false;

  const recordFlushedKeys = (now: number) => {
    for (const key of latestUpdates.keys()) {
      lastFlushAtByKey.delete(key);
      lastFlushAtByKey.set(key, now);
    }
    while (lastFlushAtByKey.size > MAX_TRACKED_FLUSH_KEYS) {
      const oldest = lastFlushAtByKey.keys().next().value;
      if (oldest === undefined) break;
      lastFlushAtByKey.delete(oldest);
    }
  };

  // cancelWindow/flushPending/offerAll run per live event or batch; sub-ms spans here would flood the rotating trace.
  const cancelWindow = Effect.fnUntraced(function* () {
    const fiber = windowFiber;
    if (!fiber) {
      return;
    }
    windowFiber = null;
    yield* Fiber.interrupt(fiber);
  });

  const flushPending = Effect.fnUntraced(function* () {
    if (pendingUpdates.size === 0) {
      return;
    }
    if (latestUpdates.size > 0) {
      recordFlushedKeys(yield* Clock.currentTimeMillis);
    }
    const items = Array.from(pendingUpdates);
    pendingUpdates.clear();
    latestUpdates.clear();
    pendingKeys.clear();
    yield* Queue.offerAll(output, items);
  }, Effect.uninterruptible);

  const flushWindow = (generation: number, delayMs: number) =>
    Effect.sleep(Duration.millis(Math.max(1, delayMs))).pipe(
      Effect.andThen(
        // Cleared under the mutex: an offer that runs right after release must see no window.
        mutex.withPermits(1)(
          Effect.suspend(() => {
            if (generation !== windowGeneration) return Effect.void;
            windowFiber = null;
            return flushPending();
          }),
        ),
      ),
    );

  // Keep each source batch together so a synchronization marker cannot pass
  // events already pulled from PubSub but still being coalesced.
  const offerAll = Effect.fnUntraced(function* (inputs: ReadonlyArray<ThreadLiveInput>) {
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* Effect.forEach(
          inputs,
          (input) =>
            Effect.gen(function* () {
              yield* budget.check;
              const key = input.kind === "event" ? coalescibleUpdateKey(input) : null;
              if (input.kind === "event" && key !== null) {
                const pendingKey = pendingKeys.get(input.event.type);
                if (pendingKey !== undefined && pendingKey !== key) latestUpdates.clear();
                pendingKeys.set(input.event.type, key);
                const previous = latestUpdates.get(key);
                yield* budget.replace(previous ? [previous] : [], [input]).pipe(
                  Effect.tap(([item]) =>
                    Effect.sync(() => {
                      if (previous) pendingUpdates.delete(previous);
                      pendingUpdates.add(item!);
                      latestUpdates.set(key, item!);
                    }),
                  ),
                  Effect.uninterruptible,
                );
                if (pendingUpdates.size >= MAX_PENDING_UPDATES) {
                  yield* cancelWindow();
                  windowGeneration += 1;
                  yield* flushPending();
                }
                return;
              }

              if (input.kind === "event") {
                yield* budget.retain(input).pipe(
                  Effect.tap((item) => Effect.sync(() => pendingUpdates.add(item))),
                  Effect.uninterruptible,
                );
              }
              yield* cancelWindow();
              windowGeneration += 1;
              yield* flushPending();
              if (input.kind === "synchronized") {
                yield* budget.retain({ kind: "synchronized" as const }).pipe(
                  Effect.flatMap((marker) => Queue.offer(output, marker)),
                  Effect.uninterruptible,
                );
              }
            }),
          { discard: true },
        );

        if (pendingUpdates.size > 0) {
          const now = yield* Clock.currentTimeMillis;
          let hasFreshKey = false;
          let minRemainingMs = COALESCE_WINDOW_MS;
          for (const key of latestUpdates.keys()) {
            const lastFlushAt = lastFlushAtByKey.get(key);
            if (lastFlushAt === undefined) {
              hasFreshKey = true;
              break;
            }
            const remaining = Math.max(0, COALESCE_WINDOW_MS - Math.max(0, now - lastFlushAt));
            if (remaining < minRemainingMs) minRemainingMs = remaining;
          }
          if (hasFreshKey) {
            yield* cancelWindow();
            windowGeneration += 1;
            yield* flushPending();
          } else if (windowFiber === null) {
            if (latestUpdates.size === 0 || minRemainingMs === 0) {
              yield* flushPending();
            } else {
              const generation = ++windowGeneration;
              windowFiber = yield* Effect.forkIn(
                flushWindow(generation, minRemainingMs),
                coalescerScope,
              );
            }
          }
        }
      }),
    );
  });

  const close = (cause?: Cause.Cause<E | LiveStreamBufferError>) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        if (closed) {
          return;
        }
        closed = true;
        windowGeneration += 1;
        yield* cancelWindow();
        budget.release(pendingUpdates);
        pendingUpdates.clear();
        latestUpdates.clear();
        pendingKeys.clear();
        lastFlushAtByKey.clear();
        budget.release(yield* Queue.clear(output).pipe(Effect.orElseSucceed(() => [])));
        if (cause) {
          yield* Queue.failCause(output, cause);
        }
        yield* Queue.shutdown(output);
        yield* Deferred.succeed(cleanupComplete, undefined);
      }),
    );

  yield* Effect.addFinalizer(() => close());
  yield* budget.failed.pipe(
    Effect.catchTags({ LiveStreamBufferError: (error) => close(Cause.fail(error)) }),
    Effect.forkScoped,
  );

  return {
    offer: (input: ThreadLiveInput) => offerAll([input]),
    close,
    end: mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* cancelWindow();
        windowGeneration += 1;
        yield* flushPending();
        yield* Queue.end(output);
      }),
    ),
    offerAll,
    stream: budget.deliver(Stream.fromQueue(output)),
    failed: budget.failed,
    closed: Deferred.await(cleanupComplete),
    usage: budget.usage,
  } as const;
});

export const coalesceThreadLiveStream = <E, R>(source: Stream.Stream<ThreadLiveEvent, E, R>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const coalescer = yield* makeThreadLiveEventCoalescer<E>();
      yield* source.pipe(
        Stream.runForEachArray(coalescer.offerAll),
        Effect.andThen(coalescer.end),
        Effect.raceFirst(coalescer.failed),
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) ? coalescer.close(exit.cause) : Effect.void,
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      return coalescer.stream;
    }),
  );
