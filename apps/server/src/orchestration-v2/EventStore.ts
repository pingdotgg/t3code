import {
  type ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";

export class EventStoreAppendEventsError extends Schema.TaggedError<
  EventStoreAppendEventsError,
  { readonly brand: unique symbol }
>()("EventStoreAppendEventsError", {
  eventCount: Schema.Number,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to append ${this.eventCount} agent orchestration event(s).`;
  }
}

export class EventStoreReadEventsError extends Schema.TaggedError<
  EventStoreReadEventsError,
  { readonly brand: unique symbol }
>()("EventStoreReadEventsError", {
  afterSequence: Schema.optional(Schema.Number),
  threadId: Schema.optional(ThreadId),
  cause: Schema.optional(Schema.Defect()),
}) {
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
  readonly prepareProgressInsert?: NonNullable<
    OrchestrationEventStore.OrchestrationEventStore["Service"]["prepareProgressInsert"]
  >;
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
    readonly eventType?: OrchestrationEventStore.AgentEventTypeFilter;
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

const layerBase: Layer.Layer<EventStoreV2, never, OrchestrationEventStore.OrchestrationEventStore> =
  Layer.effect(
    EventStoreV2,
    Effect.gen(function* () {
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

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
        ...(applicationEvents.prepareProgressInsert && {
          prepareProgressInsert: applicationEvents.prepareProgressInsert,
        }),
        append: Effect.fn("EventStoreV2.append")(function (input) {
          return applicationEvents.appendAgentEvents(input).pipe(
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
          return applicationEvents
            .appendProjectEvent(event)
            .pipe(
              Effect.mapError((cause) => new EventStoreAppendEventsError({ eventCount: 1, cause })),
            );
        }),
        read,
        readByCommandId: ({ commandId }) =>
          applicationEvents
            .readAgentEvents({ commandId })
            .pipe(Stream.mapError((cause) => new EventStoreReadEventsError({ cause }))),
        latestSequence: Effect.fn("EventStoreV2.latestSequence", { attributes: routineSpan })(
          function (input) {
            return applicationEvents.latestAgentSequence(input?.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new EventStoreReadEventsError({
                    ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                    cause,
                  }),
              ),
            );
          },
        ),
        latestApplicationSequence: applicationEvents.latestApplicationSequence.pipe(
          Effect.mapError((cause) => new EventStoreReadEventsError({ cause })),
        ),
        publishCommitted: applicationEvents.publishCommitted,
      });
    }),
  );

export const layer: Layer.Layer<EventStoreV2, never, SqlClient.SqlClient> = layerBase.pipe(
  Layer.provide(OrchestrationEventStore.layer),
);

export const layerFromOrchestrationEventStore = layerBase;
