import { expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provide(layerTestDatabase));
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerTest = Layer.mergeAll(layerTestEventSink, IdAllocator.layer, layerTestStores);

const threadId = ThreadId.make("command-output-ordering");
const itemId = TurnItemId.make("command");
const driver = ProviderDriverKind.make("pi");
const providerInstanceId = ProviderInstanceId.make("pi");

const writeSnapshot = (output: string | undefined, status: "running" | "completed" = "running") =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const now = yield* DateTime.now;
    const item: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: "tool-1", strength: "strong" },
      parentItemId: null,
      ordinal: 1,
      title: null,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
      type: "command_execution",
      status,
      input: "build",
      ...(output === undefined ? {} : { output }),
    };
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "turn-item.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: item,
        },
      ],
    });
  });

it.layer(layerTest)("CommandOutputHub replay", (it) => {
  it.effect.each([
    { timing: "before", savedOutput: "Building\nRunning tests", olderStatus: "running" },
    { timing: "after", savedOutput: "Building\nRunning tests", olderStatus: "running" },
    { timing: "before", savedOutput: undefined, olderStatus: "running" },
    { timing: "after", savedOutput: undefined, olderStatus: "running" },
    { timing: "before", savedOutput: undefined, olderStatus: "completed" },
    { timing: "after", savedOutput: undefined, olderStatus: "completed" },
    { timing: "after", savedOutput: "", olderStatus: "running" },
  ] as const)(
    "orders replay $timing the first frame with $olderStatus replay and saved output $savedOutput",
    ({ timing, savedOutput, olderStatus }) =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const readStarted = yield* Deferred.make<void>();
        const readAllowed = yield* Deferred.make<void>();
        const firstUpdateDelivered = yield* Deferred.make<void>();
        const replayAllowed = yield* Deferred.make<void>();
        const latestReplayAllowed = yield* Deferred.make<void>();
        const nextOutput = "Building\nRunning tests\nDone";
        const hub = yield* CommandOutputHub.make.pipe(
          Effect.provideService(EventSink.EventSinkV2, {
            ...eventSink,
            stream: (input) =>
              eventSink.stream(input).pipe(
                Stream.mapEffect((event) => {
                  if (
                    event.event.type !== "turn-item.updated" ||
                    event.event.payload.type !== "command_execution"
                  )
                    return Effect.succeed(event);
                  const output = event.event.payload.output;
                  if (output === savedOutput)
                    return Deferred.await(latestReplayAllowed).pipe(Effect.as(event));
                  if (timing === "after" && output === "Building") {
                    return Deferred.await(replayAllowed).pipe(Effect.as(event));
                  }
                  return Effect.succeed(event);
                }),
                Stream.flatMap((event) =>
                  Stream.concat(
                    Stream.succeed(event),
                    Stream.fromEffect(Deferred.succeed(firstUpdateDelivered, undefined)).pipe(
                      Stream.drain,
                    ),
                  ),
                ),
              ),
          }),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, {
            ...projections,
            getTurnItemSnapshot: (target) =>
              Deferred.succeed(readStarted, undefined).pipe(
                Effect.andThen(Deferred.await(readAllowed)),
                Effect.andThen(projections.getTurnItemSnapshot(target)),
              ),
          }),
        );
        yield* writeSnapshot("Starting");
        const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame>();
        yield* hub.subscribe({ threadId, itemId }).pipe(
          Stream.runForEach((frame) => Queue.offer(frames, frame)),
          Effect.forkScoped,
        );
        yield* Deferred.await(readStarted);
        yield* writeSnapshot("Building", olderStatus);
        if (timing === "before") yield* Deferred.await(firstUpdateDelivered);
        yield* writeSnapshot(savedOutput);
        yield* Deferred.succeed(readAllowed, undefined);
        expect(yield* Queue.take(frames)).toMatchObject({ text: savedOutput ?? "", running: true });

        yield* Deferred.succeed(replayAllowed, undefined);
        yield* Deferred.await(firstUpdateDelivered);
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(frames)).toBe(0);
        yield* Deferred.succeed(latestReplayAllowed, undefined);
        yield* TestClock.adjust("1 second");
        yield* writeSnapshot(nextOutput);
        expect((yield* Queue.take(frames)).text).toBe(nextOutput);
      }),
  );
});
