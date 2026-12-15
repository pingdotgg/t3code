import { expect, it } from "@effect/vitest";
import { ApplicationProjectDeletedEvent, type ApplicationStoredEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExtensionEvents from "./ExtensionEvents.ts";

const decodeEvent = Schema.decodeUnknownSync(ApplicationProjectDeletedEvent);
const event = (sequence: number) => {
  const { sequence: _, ...unsequenced } = decodeEvent({
    sequence,
    eventId: `event:${sequence}`,
    aggregateKind: "project",
    aggregateId: "project:test",
    occurredAt: "2026-01-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.deleted",
    payload: { projectId: "project:test", deletedAt: "2026-01-01T00:00:00.000Z" },
  });
  return unsequenced;
};

it.effect(
  "starts from live state and resumes delivery after the event subscription fails without replaying history",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const subscribed = yield* Deferred.make<void>();
        const disconnected = yield* Deferred.make<void>();
        const reconnected = yield* Deferred.make<void>();
        const delivered = yield* Queue.unbounded<number>();
        const initial = yield* store.appendProjectEvent(event(1));
        const stream = store.streamApplicationEvents;
        using subscription = vi
          .spyOn(store, "streamApplicationEvents")
          .mockImplementationOnce((input) =>
            Stream.unwrap(
              Deferred.succeed(subscribed, undefined).pipe(
                Effect.as(
                  Stream.merge(
                    stream(input),
                    Stream.fromEffect(
                      Deferred.await(disconnected).pipe(
                        Effect.andThen(
                          Effect.fail(new PersistenceSqlError({ operation: "fixture" })),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )
          .mockImplementationOnce((input) =>
            Stream.unwrap(Deferred.succeed(reconnected, undefined).pipe(Effect.as(stream(input)))),
          );

        yield* ExtensionEvents.run(({ data }) => {
          Queue.offerUnsafe(delivered, (data as ApplicationStoredEvent).sequence);
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        expect(subscription.mock.calls[0]?.[0]).toEqual({ afterSequence: initial.sequence });

        const next = yield* store.appendProjectEvent(event(2));
        yield* store.publishCommitted([next]);
        expect(yield* Queue.take(delivered)).toBe(next.sequence);

        yield* Deferred.succeed(disconnected, undefined);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(reconnected);
        expect(subscription.mock.calls[1]?.[0]).toEqual({ afterSequence: next.sequence });

        const latest = yield* store.appendProjectEvent(event(3));
        yield* store.publishCommitted([latest]);
        expect(yield* Queue.take(delivered)).toBe(latest.sequence);
      }),
    ).pipe(
      Effect.provide(
        OrchestrationEventStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
);
