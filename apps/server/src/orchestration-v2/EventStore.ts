import {
  type ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

export class EventStoreAppendEventsError extends Schema.TaggedError<EventStoreAppendEventsError>()(
  "EventStoreAppendEventsError",
  {
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to append ${this.eventCount} agent orchestration event(s).`;
  }
}

export class EventStoreReadEventsError extends Schema.TaggedError<EventStoreReadEventsError>()(
  "EventStoreReadEventsError",
  {
    afterSequence: Schema.optional(Schema.Number),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to read agent orchestration events."
      : `Failed to read agent orchestration events for thread ${this.threadId}.`;
  }
}

export const EventStoreV2Error = Schema.Union([
  EventStoreAppendEventsError,
  EventStoreReadEventsError,
]);
export type EventStoreV2Error = typeof EventStoreV2Error.Type;

export interface EventStoreV2Shape {
  readonly append: (input: {
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventStoreV2Error>;
  readonly appendProjectEvent: (
    event: OrchestrationEventStore.UnsequencedProjectEvent,
  ) => Effect.Effect<ApplicationProjectEvent, EventStoreV2Error>;
  readonly read: (input?: {
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly limit?: number;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventStoreV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventStoreV2Error>;
  readonly latestApplicationSequence: Effect.Effect<number, EventStoreV2Error>;
  readonly publishCommitted: (events: ReadonlyArray<ApplicationStoredEvent>) => Effect.Effect<void>;
}

export class EventStoreV2 extends Context.Service<EventStoreV2, EventStoreV2Shape>()(
  "t3/orchestration-v2/EventStore/EventStoreV2",
) {}

interface InFlightSequenceSlot {
  readonly deferred: Deferred.Deferred<Option.Option<number>, EventStoreV2Error>;
}

/** Shares concurrent global high-water reads while keeping writes strictly linearizable. */
function makeInFlightSequenceReader(read: Effect.Effect<number, EventStoreV2Error>) {
  let inFlight: InFlightSequenceSlot | undefined;
  const invalidate = () => {
    inFlight = undefined;
  };
  const readOnce: Effect.Effect<
    Option.Option<number>,
    EventStoreV2Error
  > = Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const existing = inFlight;
      if (existing !== undefined) {
        return restore(Deferred.await(existing.deferred));
      }
      const slot: InFlightSequenceSlot = {
        deferred: Deferred.makeUnsafe<Option.Option<number>, EventStoreV2Error>(),
      };
      inFlight = slot;
      return restore(read).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (inFlight === slot) {
              inFlight = undefined;
            }
            if (Exit.isSuccess(exit)) {
              return Deferred.succeed(slot.deferred, Option.some(exit.value));
            }
            if (Cause.hasInterruptsOnly(exit.cause)) {
              return Deferred.succeed(slot.deferred, Option.none());
            }
            return Deferred.failCause(slot.deferred, exit.cause);
          }).pipe(Effect.asVoid),
        ),
        Effect.asSome,
      );
    }),
  );
  const get: Effect.Effect<number, EventStoreV2Error> = Effect.gen(function* () {
    while (true) {
      const result = yield* readOnce;
      if (Option.isSome(result)) {
        return result.value;
      }
    }
  });
  return { get, invalidate } as const;
}

const layerBase: Layer.Layer<EventStoreV2, never, OrchestrationEventStore.OrchestrationEventStore> =
  Layer.effect(
    EventStoreV2,
    Effect.gen(function* () {
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const globalLatestAgentSequence = makeInFlightSequenceReader(
        applicationEvents
          .latestAgentSequence(undefined)
          .pipe(Effect.mapError((cause) => new EventStoreReadEventsError({ cause }))),
      );
      const latestApplicationSequence = makeInFlightSequenceReader(
        applicationEvents.latestApplicationSequence.pipe(
          Effect.mapError((cause) => new EventStoreReadEventsError({ cause })),
        ),
      );
      const invalidateLatestReads = Effect.sync(() => {
        globalLatestAgentSequence.invalidate();
        latestApplicationSequence.invalidate();
      });

      const read: EventStoreV2Shape["read"] = (input) =>
        applicationEvents
          .readAgentEvents({
            ...(input?.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
            ...(input?.throughSequence === undefined
              ? {}
              : { throughSequence: input.throughSequence }),
            ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
            ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
            ...(input?.limit === undefined ? {} : { limit: input.limit }),
          })
          .pipe(
            Stream.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  ...(input?.afterSequence === undefined
                    ? {}
                    : { afterSequence: input.afterSequence }),
                  ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                  cause,
                }),
            ),
          );

      return EventStoreV2.of({
        append: Effect.fn("EventStoreV2.append")(function (input) {
          return invalidateLatestReads.pipe(
            Effect.andThen(applicationEvents.appendAgentEvents(input)),
            Effect.ensuring(invalidateLatestReads),
            Effect.mapError(
              (cause) =>
                new EventStoreAppendEventsError({
                  eventCount: input.events.length,
                  cause,
                }),
            ),
          );
        }),
        appendProjectEvent: Effect.fn("EventStoreV2.appendProjectEvent")(function (event) {
          return invalidateLatestReads.pipe(
            Effect.andThen(applicationEvents.appendProjectEvent(event)),
            Effect.ensuring(invalidateLatestReads),
            Effect.mapError((cause) => new EventStoreAppendEventsError({ eventCount: 1, cause })),
          );
        }),
        read,
        readByCommandId: ({ commandId }) =>
          applicationEvents
            .readAgentEvents({ commandId })
            .pipe(Stream.mapError((cause) => new EventStoreReadEventsError({ cause }))),
        latestSequence: Effect.fn("EventStoreV2.latestSequence")(function (input) {
          const threadId = input?.threadId;
          if (threadId === undefined) {
            return globalLatestAgentSequence.get;
          }
          return applicationEvents.latestAgentSequence(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new EventStoreReadEventsError({
                  threadId,
                  cause,
                }),
            ),
          );
        }),
        latestApplicationSequence: latestApplicationSequence.get,
        publishCommitted: Effect.fn("EventStoreV2.publishCommitted")(function (events) {
          return invalidateLatestReads.pipe(
            Effect.andThen(applicationEvents.publishCommitted(events)),
          );
        }),
      });
    }),
  );

export const layer: Layer.Layer<EventStoreV2, never, SqlClient.SqlClient> = layerBase.pipe(
  Layer.provide(OrchestrationEventStore.layer),
);

export const layerFromOrchestrationEventStore = layerBase;
