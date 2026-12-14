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
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type {
  TranscriptKeys,
  TranscriptRow,
} from "../orchestration-v2/workflowTranscriptIdentity.ts";
import { replayAndBufferProjectedLiveEvents } from "../orchestration-v2/LiveStreamBudget.ts";
import { makeShellChangeLog, type ShellChanges } from "../orchestration-v2/ShellChangeLog.ts";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type OrchestrationEventStoreError,
} from "./Errors.ts";

/** Projection metadata rows: events at or below the pruned-through sequence may be gone. */
export const EVENT_LOG_PRUNED_THROUGH = "event-log-pruned-through";
export const EVENT_LOG_PRUNE_MARK = "event-log-prune-mark";

export type UnsequencedProjectEvent = ApplicationProjectEvent extends infer Event
  ? Event extends ApplicationProjectEvent
    ? Omit<Event, "sequence">
    : never
  : never;

export interface ProgressRow extends TranscriptRow {
  readonly sequence: number;
  readonly ordinal?: number;
}

export class OrchestrationEventStore extends Context.Service<
  OrchestrationEventStore,
  {
    readonly appendProjectEvent: (
      event: UnsequencedProjectEvent,
    ) => Effect.Effect<ApplicationProjectEvent, OrchestrationEventStoreError>;

    readonly prepareProgressInsert?: (
      event: OrchestrationV2DomainEvent,
      ordinal?: Statement.Fragment,
      skipUnchangedNode?: boolean,
      keys?: TranscriptKeys,
    ) => Effect.Effect<
      {
        readonly statement: Statement.Statement<ProgressRow>;
        readonly payloadJson: string;
      },
      OrchestrationEventStoreError
    >;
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
        readonly snapshotIfPresent: "now" | "on-update" | null;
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
// The event JSON codec already validated the event; decoding it again is the hot cost in replay
// and append.
const decodeV2StoredEventHeader = Schema.decodeUnknownEffect(
  OrchestrationV2StoredEvent.mapFields(({ event: _event, ...fields }) => fields),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Same result as decodeJson; only malformed input pays for the schema's error.
const parseJson = (json: string) => {
  if (typeof json !== "string") return decodeJson(json);
  try {
    return Effect.succeed<unknown>(JSON.parse(json));
  } catch {
    return decodeJson(json);
  }
};

function metadataForV2Event(event: OrchestrationV2DomainEvent): Record<string, unknown> {
  return {
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
    ...(event.driver === undefined ? {} : { driver: event.driver }),
    ...(event.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: event.providerInstanceId }),
    ...(event.rawEventId === undefined ? {} : { rawEventId: event.rawEventId }),
    ...(event.cleanup === undefined ? {} : { cleanup: event.cleanup }),
  };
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

const makeEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const committedEvents = yield* PubSub.unbounded<ApplicationStoredEvent>();
  const shellChanges = makeShellChangeLog();
  const promptHints = new Map<string, number>();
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

  // Encoding and inserts share the enclosing append span. A repeated prompt needs its
  // preceding insert's sequence before it can refer to that anchor.
  const prepareInsert = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    commandId: CommandId | undefined,
    prompts: Set<string> | undefined,
    ordinal?: Statement.Fragment,
    skipUnchangedNode = false,
    keys?: TranscriptKeys,
  ) {
    const subagent =
      event.type === "subagent.updated"
        ? event.payload
        : event.type === "turn-item.updated" && event.payload.type === "subagent"
          ? event.payload
          : undefined;
    const promptKey =
      subagent === undefined ? undefined : `${event.threadId}:${event.type}:${subagent.id}`;
    if (promptKey !== undefined && prompts !== undefined) {
      if (prompts.has(promptKey)) return undefined;
      prompts.add(promptKey);
    }
    const encoded = yield* encodeV2EventJson(event);
    const hint = promptKey === undefined ? undefined : promptHints.get(promptKey);
    const payloadJson = yield* encodeJson(encoded.payload);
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
    const metadata = yield* encodeJson(metadataForV2Event(event));
    const compareNode =
      skipUnchangedNode && event.type === "node.updated" ? event.payload.id : undefined;
    // Resolve under the writer lock. The projection uses this same payload and
    // RETURNING carries any ID changes back to live subscribers.
    const body = keys || compareNode !== undefined ? sql`incoming.payload` : storedPayload;
    const source = keys
      ? sql`FROM (
          SELECT id, CASE WHEN id IS NULL THEN original ELSE ${keys.update} END AS payload,
            CASE WHEN ${keys.nodeId} IS NULL THEN meta ELSE json_set(meta, '$.nodeId', ${keys.nodeId}) END AS metadata
          FROM (SELECT ${storedPayload} AS original, ${metadata} AS meta) LEFT JOIN resolved ON TRUE
        ) incoming`
      : compareNode !== undefined
        ? sql`FROM (SELECT ${storedPayload} AS payload, NULL AS id) incoming`
        : sql``;
    const statement = sql<ProgressRow & { readonly stores_full_prompt?: number }>`
      ${keys ? sql`WITH resolved AS MATERIALIZED (${keys.changes})` : sql``}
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
      SELECT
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
        ${commandId ?? null},
        NULL,
        ${commandId ?? null},
        ${event.rawEventId === undefined ? "server" : "provider"},
        ${ordinal ? sql`json_set(${body}, '$.ordinal', ${ordinal})` : body},
        ${keys ? sql`incoming.metadata` : metadata},
        2
      ${source}
      ${
        compareNode !== undefined
          ? sql`WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_nodes
        WHERE node_id = COALESCE(incoming.id, ${compareNode}) AND payload_json = incoming.payload)`
          : sql``
      }
      RETURNING sequence${keys ? sql`, ${keys.returning}` : sql``}${ordinal ? sql`, json_extract(payload_json, '$.ordinal') AS ordinal` : sql``}${
        hint === undefined
          ? sql``
          : sql`, json_type(payload_json, '$.promptSequence') IS NULL AS stores_full_prompt`
      }
    `;
    return { statement, promptKey, hint, event, payloadJson };
  });

  const appendAgentEvents: OrchestrationEventStore["Service"]["appendAgentEvents"] =
    /* Each append runs under the EventStoreV2.append span. */
    Effect.fnUntraced(
      function* (input) {
        const stored: Array<OrchestrationV2StoredEvent> = [];
        let index = 0;
        while (index < input.events.length) {
          const group = [];
          const prompts = input.events.length > 1 ? new Set<string>() : undefined;
          while (index < input.events.length && group.length < 64) {
            const insert = yield* prepareInsert(input.events[index]!, input.commandId, prompts);
            if (insert === undefined) break;
            group.push(insert);
            index++;
          }
          const results =
            group.length === 1
              ? [yield* group[0]!.statement]
              : yield* sql.batch(group.map(({ statement }) => statement));
          for (const [i, { event, promptKey, hint }] of group.entries()) {
            const row = results[i]?.[0];
            if (promptKey !== undefined && row !== undefined) {
              promptHints.delete(promptKey);
              promptHints.set(
                promptKey,
                hint === undefined || row.stores_full_prompt === 1 ? row.sequence : hint,
              );
              if (promptHints.size > 4096) {
                const oldest = promptHints.keys().next().value;
                if (oldest !== undefined) promptHints.delete(oldest);
              }
            }
            const { sequence, commandId } = yield* decodeV2StoredEventHeader({
              sequence: row?.sequence,
              commandId: input.commandId ?? null,
            });
            stored.push({ sequence, commandId, event });
          }
        }
        return stored;
      },
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendAgentEvents:insert",
          "OrchestrationEventStore.appendAgentEvents:decode",
        ),
      ),
    );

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
      readonly snapshotIfPresent: "now" | "on-update" | null;
    }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(payload_bytes), 0) AS "rawPayloadBytes",
        CASE WHEN MAX(event_type = 'thread.created') THEN 'now'
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'claude-transcript-ownership'
            AND last_sequence >= ${input.afterSequence}
            AND (
              ${input.threadId} GLOB 'thread:subagent:*'
              OR ${input.threadId} GLOB 'thread:provider:claudeAgent:*'
            )
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads
              WHERE thread_id = ${input.threadId}
                AND json_extract(payload_json, '$.forkedFrom.nodeId') GLOB 'node:provider:claudeAgent:native-item:*'
            )
        ) THEN CASE
          WHEN ${input.afterSequence} < ${input.throughSequence} OR EXISTS (
              SELECT 1 FROM orchestration_v2_turn_item_positions p
              WHERE p.thread_id = ${input.threadId}
                AND p.turn_item_id GLOB 'turn-item:provider:claudeAgent:native-item:*'
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items i
                  WHERE i.turn_item_id = p.turn_item_id AND i.thread_id = p.thread_id
                )
            ) THEN 'now'
          ELSE 'on-update'
        END END AS "snapshotIfPresent"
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
        snapshotIfPresent: rows[0]?.snapshotIfPresent ?? null,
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
    prepareProgressInsert: Effect.fnUntraced(
      function* (event, ordinal, skipUnchangedNode, keys) {
        return (yield* prepareInsert(
          event,
          undefined,
          undefined,
          ordinal,
          skipUnchangedNode,
          keys,
        ))!;
      },
      Effect.mapError(toPersistenceDecodeError("OrchestrationEventStore.prepareProgressInsert")),
    ),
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
      Effect.sync(() => shellChanges.record(events)).pipe(
        Effect.andThen(PubSub.publishAll(committedEvents, events)),
        Effect.asVoid,
      ),
    streamApplicationEvents,
    streamProjectedApplicationEvents,
  } satisfies OrchestrationEventStore["Service"];
});

export const layer = Layer.effect(OrchestrationEventStore, makeEventStore);
