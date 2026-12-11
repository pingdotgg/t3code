import {
  ApplicationEventMetadata,
  ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  EventId,
  IsoDateTime,
  isKnownOrchestrationV2EventType,
  NonNegativeInt,
  OrchestrationV2DomainEventJson,
  OrchestrationV2StoredEvent,
  ProjectId,
  StoredProjectIcon,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { replayAndBufferProjectedLiveEvents } from "../orchestration-v2/LiveStreamBudget.ts";
import { makeShellChangeLog, type ShellChanges } from "../orchestration-v2/ShellChangeLog.ts";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type OrchestrationEventStoreError,
} from "./Errors.ts";
import { notePersistenceWriteActivity } from "./idleHeapCompaction.ts";

/** Projection metadata rows: events at or below the pruned-through sequence may be gone. */
export const EVENT_LOG_PRUNED_THROUGH = "event-log-pruned-through";
export const EVENT_LOG_PRUNE_MARK = "event-log-prune-mark";

export type UnsequencedProjectEvent = ApplicationProjectEvent extends infer Event
  ? Event extends ApplicationProjectEvent
    ? Omit<Event, "sequence">
    : never
  : never;

export class OrchestrationEventStore extends Context.Service<
  OrchestrationEventStore,
  {
    readonly appendProjectEvent: (
      event: UnsequencedProjectEvent,
    ) => Effect.Effect<ApplicationProjectEvent, OrchestrationEventStoreError>;

    readonly appendAgentEvents: (input: {
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, OrchestrationEventStoreError>;

    /** Unknown event types fail unless skipUnknownEventTypes logs and drops them; only client replay may opt in. */
    readonly readAgentEvents: (input?: {
      readonly afterSequence?: number;
      readonly throughSequence?: number;
      readonly threadId?: ThreadId;
      readonly commandId?: CommandId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
      readonly limit?: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestrationEventStoreError>;

    readonly getAgentReplayStats: (input: {
      readonly threadId: ThreadId;
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly maxEvents: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        readonly rawPayloadBytes: number;
        readonly hasCreateEvent: boolean;
      },
      OrchestrationEventStoreError
    >;

    readonly getReplayStats: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        readonly rawPayloadBytes: number;
      },
      OrchestrationEventStoreError
    >;

    readonly latestAgentSequence: (
      threadId?: ThreadId,
    ) => Effect.Effect<number, OrchestrationEventStoreError>;

    readonly latestApplicationSequence: Effect.Effect<number, OrchestrationEventStoreError>;

    /** Replay from a cursor below this misses pruned events; resync from a snapshot instead. */
    readonly prunedThroughSequence: Effect.Effect<number, OrchestrationEventStoreError>;

    /** Unknown event types fail unless skipUnknownEventTypes logs and drops them; only client replay may opt in. */
    readonly readApplicationEvents: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;

    /**
     * The projects and threads changed after a shell cursor, from this process's log of committed
     * events; undefined when that log cannot vouch for the cursor.
     */
    readonly shellChangesAfter: (afterSequence: number) => Effect.Effect<ShellChanges | undefined>;

    /** Publish only after the surrounding event/projection transaction commits, in sequence order. */
    readonly publishCommitted: (
      events: ReadonlyArray<ApplicationStoredEvent>,
    ) => Effect.Effect<void>;

    readonly streamApplicationEvents: (input?: {
      readonly afterSequence?: number;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;
    readonly streamProjectedApplicationEvents: <A extends { readonly sequence: number }>(input: {
      readonly afterSequence?: number;
      readonly project: (event: ApplicationStoredEvent) => A;
      readonly filter?: (event: ApplicationStoredEvent) => boolean;
    }) => Stream.Stream<A, OrchestrationEventStoreError>;
  }
>()("t3/persistence/OrchestrationEventStore") {}

const encodeProjectIcon = Schema.encodeSync(StoredProjectIcon);
const decodeProjectEvent = Schema.decodeUnknownEffect(ApplicationProjectEvent);
const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const EventMetadataFromJsonString = Schema.fromJsonString(ApplicationEventMetadata);
const ProjectEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
]);
const ActorKind = Schema.Literals(["client", "server", "provider"]);

const AppendProjectEventRequestSchema = Schema.Struct({
  eventId: EventId,
  streamId: ProjectId,
  type: ProjectEventType,
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  actorKind: ActorKind,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  payloadJson: UnknownFromJsonString,
  metadataJson: EventMetadataFromJsonString,
});

const ProjectEventPersistedRowSchema = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: EventId,
  type: ProjectEventType,
  aggregateKind: Schema.Literal("project"),
  aggregateId: ProjectId,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  payload: UnknownFromJsonString,
  metadata: EventMetadataFromJsonString,
});

const READ_PAGE_SIZE = 500;

interface ApplicationEventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly command_id: string | null;
  readonly aggregate_kind: "project" | "thread";
  readonly stream_id: string;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly payload_json: string;
  readonly metadata_json: string;
  readonly application_event_version: number;
  readonly causation_event_id: string | null;
  readonly correlation_id: string | null;
}

const decodeV2EventJson = Schema.decodeUnknownEffect(OrchestrationV2DomainEventJson);
const encodeV2EventJson = Schema.encodeEffect(OrchestrationV2DomainEventJson);
// decodeV2EventJson / encodeV2EventJson already validated the event; decoding it again here is the hot cost.
const decodeV2StoredEventHeader = Schema.decodeUnknownEffect(
  OrchestrationV2StoredEvent.mapFields(({ event: _event, ...fields }) => fields),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Same result as encodeJson; avoids Effect Schema overhead on the hot append path.
const stringifyJson = (value: unknown) => {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? encodeJson(value) : Effect.succeed(json);
  } catch {
    return encodeJson(value);
  }
};
// Same result as decodeJson; only malformed input pays for the schema's error.
const parseJson = (json: string) => {
  if (typeof json !== "string") return decodeJson(json);
  try {
    return Effect.succeed<unknown>(JSON.parse(json));
  } catch {
    return decodeJson(json);
  }
};

function serializeMetadataForV2Event(event: OrchestrationV2DomainEvent): string {
  if (
    event.runId === undefined &&
    event.nodeId === undefined &&
    event.driver === undefined &&
    event.providerInstanceId === undefined &&
    event.rawEventId === undefined &&
    event.cleanup === undefined
  ) {
    return "{}";
  }
  const metadata: Record<string, unknown> = {};
  if (event.runId !== undefined) metadata.runId = event.runId;
  if (event.nodeId !== undefined) metadata.nodeId = event.nodeId;
  if (event.driver !== undefined) metadata.driver = event.driver;
  if (event.providerInstanceId !== undefined) {
    metadata.providerInstanceId = event.providerInstanceId;
  }
  if (event.rawEventId !== undefined) metadata.rawEventId = event.rawEventId;
  if (event.cleanup !== undefined) metadata.cleanup = event.cleanup;
  return JSON.stringify(metadata);
}

// Replay decodes rows one by one; a span per row would trace every replayed event.
const rowToV2StoredEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  const payload = yield* parseJson(row.payload_json);
  const metadata = yield* parseJson(row.metadata_json);
  const values =
    typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>) : {};
  const event = yield* decodeV2EventJson({
    id: row.event_id,
    threadId: row.stream_id,
    type: row.event_type,
    occurredAt: row.occurred_at,
    payload,
    ...(values.runId === undefined ? {} : { runId: values.runId }),
    ...(values.nodeId === undefined ? {} : { nodeId: values.nodeId }),
    ...(values.driver === undefined ? {} : { driver: values.driver }),
    ...(values.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: values.providerInstanceId }),
    ...(values.rawEventId === undefined ? {} : { rawEventId: values.rawEventId }),
    ...(values.cleanup === undefined ? {} : { cleanup: values.cleanup }),
  });
  const { sequence, commandId } = yield* decodeV2StoredEventHeader({
    sequence: row.sequence,
    commandId: row.command_id,
  });
  return { sequence, commandId, event };
});

const rowToProjectEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  return yield* decodeProjectEvent({
    sequence: row.sequence,
    eventId: row.event_id,
    type: row.event_type,
    aggregateKind: row.aggregate_kind,
    aggregateId: row.stream_id,
    occurredAt: row.occurred_at,
    commandId: row.command_id,
    causationEventId: row.causation_event_id,
    correlationId: row.correlation_id,
    payload: yield* parseJson(row.payload_json),
    metadata: yield* parseJson(row.metadata_json),
  });
});

function rowToApplicationStoredEvent(
  row: ApplicationEventRow,
): Effect.Effect<ApplicationStoredEvent, Schema.SchemaError> {
  return row.aggregate_kind === "project" ? rowToProjectEvent(row) : rowToV2StoredEvent(row);
}

const isKnownProjectEventType = Schema.is(ProjectEventType);

const keepKnownEventTypeRow = (row: ApplicationEventRow) =>
  (
    row.aggregate_kind === "project"
      ? isKnownProjectEventType(row.event_type)
      : isKnownOrchestrationV2EventType(row.event_type)
  )
    ? Effect.succeed(true)
    : Effect.logWarning("Skipping an application event row with an unknown event type", {
        aggregateKind: row.aggregate_kind,
        sequence: row.sequence,
        eventTypeLength: row.event_type.length,
      }).pipe(Effect.as(false));

function inferActorKind(event: UnsequencedProjectEvent): typeof ActorKind.Type {
  if (event.commandId !== null && event.commandId.startsWith("provider:")) {
    return "provider";
  }
  if (event.commandId !== null && event.commandId.startsWith("server:")) {
    return "server";
  }
  if (
    event.metadata.providerTurnId !== undefined ||
    event.metadata.providerItemId !== undefined ||
    event.metadata.adapterKey !== undefined
  ) {
    return "provider";
  }
  if (event.commandId === null) {
    return "server";
  }
  return "client";
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): OrchestrationEventStoreError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const STREAMING_TEXT_COMPACT_MIN_CHARS = 64;
const STREAMING_TEXT_HINT_CAP = 256;
const PROMPT_HINT_CAP = 256;

const makeEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const committedEvents = yield* PubSub.unbounded<ApplicationStoredEvent>();
  const shellChanges = makeShellChangeLog();
  const promptHints = new Map<string, number>();
  // Tracks the latest streaming row per entity so prefix-extending updates compact the prior row in O(1).
  const streamingTextHints = new Map<
    string,
    { readonly sequence: number; readonly textLength: number }
  >();
  const restoredPayloadJson = sql`CASE
    WHEN orchestration_events.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.promptSequence') = 'integer'
    THEN json_set(
      json_remove(orchestration_events.payload_json, '$.promptSequence'),
      '$.prompt',
      (SELECT json_extract(anchor.payload_json, '$.prompt')
       FROM orchestration_events AS anchor
       WHERE anchor.sequence = json_extract(orchestration_events.payload_json, '$.promptSequence'))
    )
    WHEN orchestration_events.event_type IN ('message.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.textPrefixLength') = 'integer'
    THEN json_set(
      json_remove(orchestration_events.payload_json, '$.textPrefixLength'),
      '$.text',
      COALESCE(
        substr(
          (SELECT json_extract(anchor.payload_json, '$.text')
           FROM orchestration_events AS anchor
             INDEXED BY idx_orchestration_events_agent_stream_sequence
           WHERE anchor.application_event_version = 2
             AND anchor.aggregate_kind = 'thread'
             AND anchor.stream_id = orchestration_events.stream_id
             AND anchor.sequence > orchestration_events.sequence
             AND anchor.event_type = orchestration_events.event_type
             AND json_extract(anchor.payload_json, '$.id') = json_extract(orchestration_events.payload_json, '$.id')
             AND json_type(anchor.payload_json, '$.textPrefixLength') IS NULL
           ORDER BY anchor.sequence ASC
           LIMIT 1),
          1,
          json_extract(orchestration_events.payload_json, '$.textPrefixLength')
        ),
        ''
      )
    )
    ELSE orchestration_events.payload_json
  END`;

  const appendProjectEventRow = SqlSchema.findOne({
    Request: AppendProjectEventRequestSchema,
    Result: ProjectEventPersistedRowSchema,
    execute: (request) =>
      sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json,
          application_event_version
        )
        VALUES (
          ${request.eventId},
          'project',
          ${request.streamId},
          COALESCE(
            (
              SELECT stream_version + 1
              FROM orchestration_events
              WHERE aggregate_kind = 'project'
                AND stream_id = ${request.streamId}
              ORDER BY stream_version DESC
              LIMIT 1
            ),
            0
          ),
          ${request.type},
          ${request.occurredAt},
          ${request.commandId},
          ${request.causationEventId},
          ${request.correlationId},
          ${request.actorKind},
          ${request.payloadJson},
          ${request.metadataJson},
          2
        )
        RETURNING
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          correlation_id AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
      `,
  });

  const appendProjectEvent: OrchestrationEventStore["Service"]["appendProjectEvent"] = (event) =>
    appendProjectEventRow({
      eventId: event.eventId,
      streamId: event.aggregateId,
      type: event.type,
      causationEventId: event.causationEventId,
      correlationId: event.correlationId,
      actorKind: inferActorKind(event),
      occurredAt: event.occurredAt,
      commandId: event.commandId,
      payloadJson:
        event.type === "project.deleted" || !event.payload.projectIcon
          ? event.payload
          : { ...event.payload, projectIcon: encodeProjectIcon(event.payload.projectIcon) },
      metadataJson: event.metadata,
    }).pipe(
      Effect.flatMap((row) => decodeProjectEvent(row)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendProjectEvent:insert",
          "OrchestrationEventStore.appendProjectEvent:decode",
        ),
      ),
    );

  const readApplicationRows = (input: {
    readonly afterSequence: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly commandId?: CommandId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly onlyAgentEvents?: boolean;
    readonly limit: number;
  }) =>
    sql<ApplicationEventRow>`
      SELECT
        sequence,
        event_id,
        command_id,
        aggregate_kind,
        stream_id,
        event_type,
        occurred_at,
        ${restoredPayloadJson} AS payload_json,
        metadata_json,
        application_event_version,
        causation_event_id,
        correlation_id
      FROM orchestration_events
      ${
        // Otherwise the sequence index wins and command lookups scan every V2 event.
        input.commandId !== undefined
          ? sql`INDEXED BY idx_orch_events_command_id`
          : input.onlyAgentEvents === true
            ? sql``
            : sql`INDEXED BY idx_orchestration_events_application_high_water`
      }
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence ?? Number.MAX_SAFE_INTEGER}
        AND (
          ${
            input.onlyAgentEvents === true
              ? sql`application_event_version = 2 AND aggregate_kind = 'thread'`
              : sql`aggregate_kind = 'project'
                    OR (application_event_version = 2 AND aggregate_kind = 'thread')`
          }
        )
        AND ${sql.and([
          ...(input.threadId === undefined ? [] : [sql`stream_id = ${input.threadId}`]),
          ...(input.commandId === undefined ? [] : [sql`command_id = ${input.commandId}`]),
          ...(input.eventType === undefined ? [] : [sql`event_type = ${input.eventType}`]),
        ])}
      ORDER BY sequence ASC
      LIMIT ${input.limit}
    `.pipe(NodeSqliteClient.readOnly);

  const appendAgentEvents: OrchestrationEventStore["Service"]["appendAgentEvents"] = (input) =>
    Effect.suspend(() => {
      const pendingStreamingTextHints = new Map<
        string,
        { readonly sequence: number; readonly textLength: number } | null
      >();
      const writeBatch = Effect.forEach(
        input.events,
        (event) =>
          Effect.gen(function* () {
            const encoded = yield* encodeV2EventJson(event);
            const subagent =
              encoded.type === "subagent.updated"
                ? encoded.payload
                : encoded.type === "turn-item.updated" && encoded.payload.type === "subagent"
                  ? encoded.payload
                  : undefined;
            const promptKey =
              subagent === undefined ? undefined : `${event.threadId}:${event.type}:${subagent.id}`;
            const hint = promptKey === undefined ? undefined : promptHints.get(promptKey);
            const payloadJson = yield* stringifyJson(encoded.payload);
            // Deduplicate repeated progress prompts via anchor rows; pruning keeps anchors that retained rows reference.
            const storedPayload =
              hint !== undefined && subagent !== undefined
                ? sql`CASE WHEN EXISTS (
                    SELECT 1 FROM orchestration_events
                    WHERE sequence = ${hint}
                      AND aggregate_kind = 'thread'
                      AND stream_id = ${event.threadId}
                      AND json_type(payload_json, '$.promptSequence') IS NULL
                      AND json_extract(payload_json, '$.prompt') = ${subagent.prompt}
                  ) THEN json_set(${payloadJson}, '$.prompt', '', '$.promptSequence', CAST(${hint} AS INTEGER))
                  ELSE ${payloadJson} END`
                : sql`${payloadJson}`;
            const rows = yield* sql<{
              readonly sequence: number;
              readonly stores_full_prompt?: number;
            }>`
              INSERT INTO orchestration_events (
                event_id,
                aggregate_kind,
                stream_id,
                stream_version,
                event_type,
                occurred_at,
                command_id,
                causation_event_id,
                correlation_id,
                actor_kind,
                payload_json,
                metadata_json,
                application_event_version
              )
              VALUES (
                ${event.id},
                'thread',
                ${event.threadId},
                COALESCE(
                  (
                    SELECT MAX(stream_version) + 1
                    FROM orchestration_events
                    WHERE aggregate_kind = 'thread' AND stream_id = ${event.threadId}
                  ),
                  0
                ),
                ${event.type},
                ${encoded.occurredAt},
                ${input.commandId ?? null},
                NULL,
                ${input.commandId ?? null},
                ${event.rawEventId === undefined ? "server" : "provider"},
                ${storedPayload},
                ${serializeMetadataForV2Event(event)},
                2
              )
              RETURNING sequence${
                hint === undefined
                  ? sql``
                  : sql`, json_type(payload_json, '$.promptSequence') IS NULL AS stores_full_prompt`
              }
            `;
            const streamingText =
              encoded.type === "message.updated" && encoded.payload.role === "assistant"
                ? {
                    id: encoded.payload.id,
                    key: `${event.type}:${encoded.payload.id}`,
                    textLength: encoded.payload.text.length,
                    streaming: encoded.payload.streaming,
                  }
                : encoded.type === "turn-item.updated" &&
                    (encoded.payload.type === "assistant_message" ||
                      encoded.payload.type === "reasoning")
                  ? {
                      id: encoded.payload.id,
                      key: `${event.type}:${encoded.payload.id}`,
                      textLength: encoded.payload.text.length,
                      streaming: encoded.payload.streaming,
                    }
                  : undefined;
            const row = rows[0];
            if (streamingText !== undefined && row !== undefined) {
              const previousHint = pendingStreamingTextHints.has(streamingText.key)
                ? (pendingStreamingTextHints.get(streamingText.key) ?? undefined)
                : streamingTextHints.get(streamingText.key);
              if (
                previousHint !== undefined &&
                previousHint.textLength >= STREAMING_TEXT_COMPACT_MIN_CHARS &&
                streamingText.textLength >= previousHint.textLength
              ) {
                // Compact the superseded streaming prefix row in O(1) so overflow pages are freed
                // and reused immediately instead of accumulating O(N^2) cumulative text snapshots.
                yield* sql`
                  UPDATE orchestration_events
                  SET payload_json = json_set(
                    payload_json,
                    '$.text',
                    '',
                    '$.textPrefixLength',
                    length(json_extract(payload_json, '$.text'))
                  )
                  WHERE sequence = ${previousHint.sequence}
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${event.threadId}
                    AND event_type = ${event.type}
                    AND json_extract(payload_json, '$.id') = ${streamingText.id}
                    AND json_type(payload_json, '$.textPrefixLength') IS NULL
                    AND json_type(payload_json, '$.streaming') = 'true'
                    AND substr(
                      (SELECT json_extract(latest.payload_json, '$.text')
                       FROM orchestration_events AS latest
                       WHERE latest.sequence = ${row.sequence}),
                      1,
                      length(json_extract(payload_json, '$.text'))
                    ) = json_extract(payload_json, '$.text')
                `;
              }
              pendingStreamingTextHints.set(
                streamingText.key,
                streamingText.streaming
                  ? { sequence: row.sequence, textLength: streamingText.textLength }
                  : null,
              );
            }
            if (promptKey !== undefined && row !== undefined) {
              promptHints.delete(promptKey);
              promptHints.set(
                promptKey,
                hint === undefined || row.stores_full_prompt === 1 ? row.sequence : hint,
              );
              if (promptHints.size > PROMPT_HINT_CAP) {
                const oldest = promptHints.keys().next().value;
                if (oldest !== undefined) promptHints.delete(oldest);
              }
            }
            const { sequence, commandId } = yield* decodeV2StoredEventHeader({
              sequence: row?.sequence,
              commandId: input.commandId ?? null,
            });
            return { sequence, commandId, event };
          }),
        { concurrency: 1 },
      );
      return (input.events.length > 0 ? sql.withTransaction(writeBatch) : writeBatch).pipe(
        Effect.tap((appended) =>
          Effect.suspend(() => {
            for (const [key, nextHint] of pendingStreamingTextHints) {
              streamingTextHints.delete(key);
              if (nextHint !== null) {
                streamingTextHints.set(key, nextHint);
                if (streamingTextHints.size > STREAMING_TEXT_HINT_CAP) {
                  const oldest = streamingTextHints.keys().next().value;
                  if (oldest !== undefined) streamingTextHints.delete(oldest);
                }
              }
            }
            return appended.length === 0
              ? Effect.void
              : Clock.currentTimeMillis.pipe(
                  Effect.tap((nowMs) =>
                    Effect.sync(() => notePersistenceWriteActivity(nowMs, appended.length)),
                  ),
                  Effect.asVoid,
                );
          }),
        ),
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "OrchestrationEventStore.appendAgentEvents:insert",
            "OrchestrationEventStore.appendAgentEvents:decode",
          ),
        ),
      );
    });

  const readAgentEvents: OrchestrationEventStore["Service"]["readAgentEvents"] = (input) => {
    const totalLimit =
      input?.limit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(input.limit));
    if (totalLimit === 0) {
      return Stream.empty;
    }
    return Stream.paginate(
      { cursor: input?.afterSequence ?? 0, remaining: totalLimit },
      ({ cursor, remaining }) => {
        const pageLimit = Math.min(remaining, READ_PAGE_SIZE);
        return readApplicationRows({
          afterSequence: cursor,
          ...(input?.throughSequence === undefined
            ? {}
            : { throughSequence: input.throughSequence }),
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.commandId === undefined ? {} : { commandId: input.commandId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
          onlyAgentEvents: true,
          limit: pageLimit,
        }).pipe(
          Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readAgentEvents:query")),
          Effect.map((rows) => {
            const last = rows.at(-1);
            const nextRemaining = remaining - rows.length;
            return [
              rows,
              last === undefined ||
              rows.length < pageLimit ||
              nextRemaining <= 0 ||
              (input?.throughSequence !== undefined && last.sequence >= input.throughSequence)
                ? Option.none()
                : Option.some({ cursor: last.sequence, remaining: nextRemaining }),
            ] as const;
          }),
        );
      },
    ).pipe(
      // Query the next page on the reader while this one decodes.
      Stream.bufferArray({ capacity: 1 }),
      input?.skipUnknownEventTypes === true ? Stream.filterEffect(keepKnownEventTypeRow) : identity,
      Stream.mapEffect((row) =>
        rowToV2StoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readAgentEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readAgentEvents"),
    );
  };

  const getAgentReplayStats: OrchestrationEventStore["Service"]["getAgentReplayStats"] = (input) =>
    sql<{
      readonly eventCount: number;
      readonly rawPayloadBytes: number;
      readonly hasCreateEvent: number;
    }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(payload_bytes), 0) AS "rawPayloadBytes",
        COALESCE(MAX(event_type = 'thread.created'), 0) AS "hasCreateEvent"
      FROM (
        SELECT octet_length(${restoredPayloadJson}) AS payload_bytes, event_type
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
          AND application_event_version = 2
          AND sequence > ${input.afterSequence}
          AND sequence <= ${input.throughSequence}
        ORDER BY sequence ASC
        LIMIT ${Math.max(0, Math.floor(input.maxEvents)) + 1}
      )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getAgentReplayStats:query")),
      Effect.map((rows) => ({
        eventCount: rows[0]?.eventCount ?? 0,
        rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
        hasCreateEvent: (rows[0]?.hasCreateEvent ?? 0) !== 0,
      })),
    );

  const getReplayStats: OrchestrationEventStore["Service"]["getReplayStats"] = (input) =>
    sql<{ readonly eventCount: number; readonly rawPayloadBytes: number }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(octet_length(${restoredPayloadJson})), 0) AS "rawPayloadBytes"
      FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence}
        AND (
          aggregate_kind = 'project'
          OR (application_event_version = 2 AND aggregate_kind = 'thread')
        )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getReplayStats:query")),
      Effect.map((rows) => ({
        eventCount: rows[0]?.eventCount ?? 0,
        rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
      })),
    );

  const latestAgentSequence: OrchestrationEventStore["Service"]["latestAgentSequence"] = (
    threadId,
  ) =>
    sql<{ readonly sequence: number | null }>`
      SELECT MAX(sequence) AS sequence
      FROM orchestration_events
      ${
        threadId === undefined
          ? // The planner can otherwise pick the covering stream index and scan every agent event.
            sql`INDEXED BY idx_orchestration_events_application_sequence`
          : sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
      }
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        ${threadId === undefined ? sql`` : sql`AND stream_id = ${threadId}`}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.latestAgentSequence:query")),
    );

  // The OR planner otherwise scans every V2 event instead of seeking the final sequence.
  const latestApplicationSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.sequence ?? 0),
    Effect.mapError(
      toPersistenceSqlError("OrchestrationEventStore.latestApplicationSequence:query"),
    ),
  );

  const prunedThroughSequence = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.last_sequence ?? 0),
    Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.prunedThroughSequence:query")),
  );

  // Advance over raw rows so even a full page of unknown types cannot end replay early.
  const catchUpApplicationEvents = (input: {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly skipUnknownEventTypes?: boolean;
  }): Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError> =>
    Stream.paginate(input.afterSequence, (afterSequence) =>
      readApplicationRows({
        afterSequence,
        throughSequence: input.throughSequence,
        limit: READ_PAGE_SIZE,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlError("OrchestrationEventStore.readApplicationEvents:query"),
        ),
        Effect.map((rows) => {
          const last = rows.at(-1);
          return [
            rows,
            last === undefined ||
            rows.length < READ_PAGE_SIZE ||
            last.sequence >= input.throughSequence
              ? Option.none()
              : Option.some(last.sequence),
          ] as const;
        }),
      ),
    ).pipe(
      // Query the next page on the reader while this one decodes.
      Stream.bufferArray({ capacity: 1 }),
      input.skipUnknownEventTypes === true ? Stream.filterEffect(keepKnownEventTypeRow) : identity,
      Stream.mapEffect((row) =>
        rowToApplicationStoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readApplicationEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readApplicationEvents"),
    );

  const streamProjectedApplicationEvents: OrchestrationEventStore["Service"]["streamProjectedApplicationEvents"] =
    (input) =>
      replayAndBufferProjectedLiveEvents<
        ApplicationStoredEvent,
        ReturnType<typeof input.project>,
        OrchestrationEventStoreError,
        never
      >({
        subscribe: PubSub.subscribe(committedEvents),
        latestSequence: latestApplicationSequence,
        afterSequence: input.afterSequence ?? 0,
        project: input.project,
        ...(input.filter === undefined ? {} : { filter: input.filter }),
        replay: (throughSequence) =>
          catchUpApplicationEvents({
            afterSequence: input?.afterSequence ?? 0,
            throughSequence,
          }),
      }).pipe(
        Stream.catchTag("LiveStreamBufferError", (cause) =>
          Stream.fail(
            toPersistenceSqlError("OrchestrationEventStore.streamApplicationEvents:buffer")(cause),
          ),
        ),
      );

  const streamApplicationEvents: OrchestrationEventStore["Service"]["streamApplicationEvents"] = (
    input,
  ) => streamProjectedApplicationEvents({ ...input, project: (event) => event });

  return {
    appendProjectEvent,
    appendAgentEvents,
    readAgentEvents,
    getAgentReplayStats,
    getReplayStats,
    latestAgentSequence,
    latestApplicationSequence,
    prunedThroughSequence,
    readApplicationEvents: catchUpApplicationEvents,
    shellChangesAfter: (afterSequence) =>
      Effect.sync(() => shellChanges.changesAfter(afterSequence)),
    // Record first, so no cursor a live subscriber reaches is past the log's head.
    publishCommitted: (events) =>
      events.length === 0
        ? Effect.void
        : Effect.sync(() => shellChanges.record(events)).pipe(
            Effect.andThen(PubSub.publishAll(committedEvents, events)),
            Effect.asVoid,
          ),
    streamApplicationEvents,
    streamProjectedApplicationEvents,
  } satisfies OrchestrationEventStore["Service"];
});

export const layer = Layer.effect(OrchestrationEventStore, makeEventStore);
