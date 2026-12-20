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
  TrimmedString,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Stream from "effect/Stream";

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

export class OrchestrationEventStore extends Context.Service<
  OrchestrationEventStore,
  {
    readonly appendProjectEvent: (
      event: UnsequencedProjectEvent,
    ) => Effect.Effect<ApplicationProjectEvent, OrchestrationEventStoreError>;

    /** `decoded`: the caller just decoded `event` with the domain schema. */
    readonly prepareProgressInsert?: (
      event: OrchestrationV2DomainEvent,
      ordinal?: Statement.Fragment,
      skipUnchangedNode?: boolean,
      decoded?: boolean,
    ) => Effect.Effect<
      {
        readonly statement: Statement.Statement<{
          readonly sequence: number;
          readonly ordinal?: number;
        }>;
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
// Dispatch directly to the matching union member so hot appends/replays skip Schema.Literals scans.
interface V2EventMemberCodec {
  readonly encodeExit: (
    event: OrchestrationV2DomainEvent,
  ) => Exit.Exit<typeof OrchestrationV2DomainEventJson.Encoded, Schema.SchemaError>;
  readonly decodeExit: (
    input: unknown,
  ) => Exit.Exit<OrchestrationV2DomainEvent, Schema.SchemaError>;
}

const v2EventCodecsByType = (() => {
  const map = new Map<string, V2EventMemberCodec>();
  for (const member of OrchestrationV2DomainEventJson.members) {
    const typeAst = member.fields.type.ast;
    const codec: V2EventMemberCodec = {
      encodeExit: Schema.encodeExit(member as unknown as typeof OrchestrationV2DomainEventJson),
      decodeExit: Schema.decodeUnknownExit(
        member as unknown as typeof OrchestrationV2DomainEventJson,
      ),
    };
    if (typeAst._tag === "Literal") {
      map.set(String(typeAst.literal), codec);
    } else if (typeAst._tag === "Union") {
      for (const sub of typeAst.types) {
        if (sub._tag === "Literal") map.set(String(sub.literal), codec);
      }
    }
  }
  return map;
})();

const encodeV2EventJsonFast = (
  event: OrchestrationV2DomainEvent,
): typeof OrchestrationV2DomainEventJson.Encoded | undefined => {
  const codec = v2EventCodecsByType.get(event.type);
  if (codec === undefined) return undefined;
  const exit = codec.encodeExit(event);
  return Exit.isSuccess(exit) ? exit.value : undefined;
};

const decodeV2EventJsonFast = (
  eventType: string,
  raw: unknown,
): OrchestrationV2DomainEvent | undefined => {
  const codec = v2EventCodecsByType.get(eventType);
  if (codec === undefined) return undefined;
  const exit = codec.decodeExit(raw);
  return Exit.isSuccess(exit) ? exit.value : undefined;
};

// The event JSON codec already validated the event; decoding it again is the hot cost in replay
// and append.
const V2StoredEventHeaderSchema = OrchestrationV2StoredEvent.mapFields(
  ({ event: _event, ...fields }) => fields,
);
const decodeV2StoredEventHeader = Schema.decodeUnknownEffect(V2StoredEventHeaderSchema);
const isV2StoredEventSequence = Schema.is(V2StoredEventHeaderSchema.fields.sequence);
const isV2StoredEventCommandId = Schema.is(V2StoredEventHeaderSchema.fields.commandId);
const decodeV2StoredEventHeaderFast = (
  sequence: unknown,
  commandId: unknown,
): typeof V2StoredEventHeaderSchema.Type | undefined => {
  if (!isV2StoredEventSequence(sequence)) return undefined;
  if (commandId === null) return { sequence, commandId: null };
  if (isV2StoredEventCommandId(commandId) && commandId.trim() === commandId) {
    return { sequence, commandId };
  }
  return undefined;
};

// Avoid re-encoding the same domain event payload when ProjectionStore projects it right after append.
const encodedEventPayloads = new WeakMap<OrchestrationV2DomainEvent, string>();

export function readEncodedEventPayloadJson(event: OrchestrationV2DomainEvent): string | undefined {
  return encodedEventPayloads.get(event);
}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Trimming is idempotent and a UTC DateTime's toJSON writes the codec's ISO string, so these
// encodings leave a freshly decoded value's JSON unchanged.
const decodedJsonTransformations = new Set(
  [TrimmedString, Schema.DateTimeUtcFromString].flatMap(
    ({ ast }) => ast.encoding?.map(({ transformation }) => transformation) ?? [],
  ),
);
const encodesLikeDecoded = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST>): boolean => {
  if (seen.has(ast)) return true;
  seen.add(ast);
  if (ast.encoding?.some(({ transformation }) => !decodedJsonTransformations.has(transformation)))
    return false;
  const all = (asts: ReadonlyArray<SchemaAST.AST>) =>
    asts.every((child) => encodesLikeDecoded(child, seen));
  switch (ast._tag) {
    case "Objects":
      return (
        all(ast.propertySignatures.map(({ type }) => type)) &&
        all(ast.indexSignatures.flatMap(({ parameter, type }) => [parameter, type]))
      );
    case "Arrays":
      return all([...ast.elements, ...ast.rest]);
    case "Union":
      return all(ast.types);
    case "Suspend":
      return encodesLikeDecoded(ast.thunk(), seen);
    case "Declaration":
      return ast.encoding !== undefined;
    case "BigInt":
    case "Symbol":
    case "UniqueSymbol":
      return false;
    default:
      return true;
  }
};
type DecodedPayloadCheck = (payload: Readonly<Record<PropertyKey, unknown>>) => boolean;
/** Fields whose codec may rewrite a decoded value must be absent, or an empty plain list. */
const decodedPayloadCheck = (ast: SchemaAST.AST): DecodedPayloadCheck | undefined => {
  if (encodesLikeDecoded(ast, new Set())) return () => true;
  if (ast.encoding !== undefined) return undefined;
  if (SchemaAST.isUnion(ast)) {
    const byType = new Map<unknown, DecodedPayloadCheck>();
    for (const member of ast.types) {
      const tag = SchemaAST.isObjects(member)
        ? member.propertySignatures.find(({ name }) => name === "type")?.type
        : undefined;
      const check = decodedPayloadCheck(member);
      if (tag !== undefined && SchemaAST.isLiteral(tag) && check) byType.set(tag.literal, check);
    }
    return (payload) => byType.get(payload.type)?.(payload) === true;
  }
  if (!SchemaAST.isObjects(ast) || ast.indexSignatures.length > 0) return undefined;
  const rewritten = ast.propertySignatures
    .filter(({ type }) => !encodesLikeDecoded(type, new Set()))
    .map(({ name, type }) => ({
      name,
      emptyList: SchemaAST.isArrays(type) && type.encoding === undefined,
    }));
  return (payload) =>
    rewritten.every(({ name, emptyList }) => {
      const value = payload[name];
      return value === undefined || (emptyList && Array.isArray(value) && value.length === 0);
    });
};
const decodedPayloadChecks = new Map(
  OrchestrationV2DomainEventJson.members.flatMap((member) => {
    const check = decodedPayloadCheck(member.fields.payload.ast);
    const type = member.fields.type.ast;
    const types = SchemaAST.isLiteral(type)
      ? [type.literal]
      : SchemaAST.isUnion(type)
        ? type.types.flatMap((literal) => (SchemaAST.isLiteral(literal) ? [literal.literal] : []))
        : [];
    return check === undefined ? [] : types.map((literal) => [literal, check] as const);
  }),
);
/** True when stringifying a freshly decoded event's payload matches the JSON event codec. */
const encodesAsDecoded = (event: OrchestrationV2DomainEvent) =>
  decodedPayloadChecks.get(event.type)?.(event.payload) === true;

const PARSE_FAILED = Symbol("parseFailed");
const stringifyJsonSync = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};
const parseJsonSync = (json: string): unknown => {
  if (typeof json !== "string") return PARSE_FAILED;
  try {
    return JSON.parse(json);
  } catch {
    return PARSE_FAILED;
  }
};
// Same result as decodeJson; only malformed input pays for the schema's error.
const parseJson = (json: string) => {
  const parsed = parseJsonSync(json);
  return parsed === PARSE_FAILED ? decodeJson(json) : Effect.succeed(parsed);
};

function stringifyMetadataForV2Event(event: OrchestrationV2DomainEvent): string {
  const { runId, nodeId, driver, providerInstanceId, rawEventId, cleanup } = event;
  if (
    runId === undefined &&
    nodeId === undefined &&
    driver === undefined &&
    providerInstanceId === undefined &&
    rawEventId === undefined &&
    cleanup === undefined
  ) {
    return "{}";
  }
  const metadata: Record<string, unknown> = {};
  if (runId !== undefined) metadata.runId = runId;
  if (nodeId !== undefined) metadata.nodeId = nodeId;
  if (driver !== undefined) metadata.driver = driver;
  if (providerInstanceId !== undefined) metadata.providerInstanceId = providerInstanceId;
  if (rawEventId !== undefined) metadata.rawEventId = rawEventId;
  if (cleanup !== undefined) metadata.cleanup = cleanup;
  return JSON.stringify(metadata);
}

// Replay decodes rows one by one; a span per row would trace every replayed event.
const rowToV2StoredEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  const parsedPayload = parseJsonSync(row.payload_json);
  const payload =
    parsedPayload === PARSE_FAILED ? yield* decodeJson(row.payload_json) : parsedPayload;
  let values: Record<string, unknown> | undefined;
  if (row.metadata_json !== "{}") {
    const parsedMetadata = parseJsonSync(row.metadata_json);
    const metadata =
      parsedMetadata === PARSE_FAILED ? yield* decodeJson(row.metadata_json) : parsedMetadata;
    if (typeof metadata === "object" && metadata !== null) {
      values = metadata as Record<string, unknown>;
    }
  }
  const rawEvent: Record<string, unknown> = {
    id: row.event_id,
    threadId: row.stream_id,
    type: row.event_type,
    occurredAt: row.occurred_at,
    payload,
  };
  if (values !== undefined) {
    if (values.runId !== undefined) rawEvent.runId = values.runId;
    if (values.nodeId !== undefined) rawEvent.nodeId = values.nodeId;
    if (values.driver !== undefined) rawEvent.driver = values.driver;
    if (values.providerInstanceId !== undefined) {
      rawEvent.providerInstanceId = values.providerInstanceId;
    }
    if (values.rawEventId !== undefined) rawEvent.rawEventId = values.rawEventId;
    if (values.cleanup !== undefined) rawEvent.cleanup = values.cleanup;
  }
  const event =
    decodeV2EventJsonFast(row.event_type, rawEvent) ?? (yield* decodeV2EventJson(rawEvent));
  const header =
    decodeV2StoredEventHeaderFast(row.sequence, row.command_id) ??
    (yield* decodeV2StoredEventHeader({
      sequence: row.sequence,
      commandId: row.command_id,
    }));
  return { sequence: header.sequence, commandId: header.commandId, event };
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
  const hasPromptReference = sql`orchestration_events.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.promptSequence') = 'integer'`;
  const payloadWithPrompt = sql`json_set(
      json_remove(orchestration_events.payload_json, '$.promptSequence'),
      '$.prompt',
      (SELECT json_extract(anchor.payload_json, '$.prompt')
       FROM orchestration_events AS anchor
       WHERE anchor.sequence = json_extract(orchestration_events.payload_json, '$.promptSequence'))
    )`;
  const restoredPayloadJson = sql`CASE
    WHEN ${hasPromptReference} THEN ${payloadWithPrompt}
    ELSE orchestration_events.payload_json
  END`;
  // octet_length on a bare column reads the size from the record header; wrapping the CASE
  // would load every payload (and its overflow pages) just to measure it.
  const restoredPayloadBytes = sql`CASE
    WHEN ${hasPromptReference} THEN octet_length(${payloadWithPrompt})
    ELSE octet_length(orchestration_events.payload_json)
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
            ? input.threadId !== undefined
              ? sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
              : sql`INDEXED BY idx_orchestration_events_application_sequence`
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
    decoded = false,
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
    const encoded = decoded
      ? { occurredAt: DateTime.formatIso(event.occurredAt), payload: event.payload }
      : (encodeV2EventJsonFast(event) ?? (yield* encodeV2EventJson(event)));
    const hint = promptKey === undefined ? undefined : promptHints.get(promptKey);
    const payloadJson = stringifyJsonSync(encoded.payload) ?? (yield* encodeJson(encoded.payload));
    if (ordinal === undefined) encodedEventPayloads.set(event, payloadJson);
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
    const compareNode =
      skipUnchangedNode && event.type === "node.updated" ? event.payload.id : undefined;
    const statement = sql<{
      readonly sequence: number;
      readonly stores_full_prompt?: number;
      readonly ordinal?: number;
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
        ${compareNode !== undefined ? sql`incoming.payload` : ordinal ? sql`json_set(${storedPayload}, '$.ordinal', ${ordinal})` : storedPayload},
        ${stringifyMetadataForV2Event(event)},
        2
      ${
        compareNode === undefined
          ? sql``
          : sql`
        FROM (SELECT ${storedPayload} AS payload) incoming
        WHERE NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes
          WHERE node_id = ${compareNode} AND payload_json = incoming.payload)
      `
      }
      RETURNING sequence${ordinal ? sql`, json_extract(payload_json, '$.ordinal') AS ordinal` : sql``}${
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
            const rawCommandId = input.commandId ?? null;
            const header =
              decodeV2StoredEventHeaderFast(row?.sequence, rawCommandId) ??
              (yield* decodeV2StoredEventHeader({
                sequence: row?.sequence,
                commandId: rawCommandId,
              }));
            stored.push({ sequence: header.sequence, commandId: header.commandId, event });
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
      readonly hasCreateEvent: number;
    }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(payload_bytes), 0) AS "rawPayloadBytes",
        COALESCE(MAX(event_type = 'thread.created'), 0) AS "hasCreateEvent"
      FROM (
        SELECT ${restoredPayloadBytes} AS payload_bytes, event_type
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
        COALESCE(SUM(${restoredPayloadBytes}), 0) AS "rawPayloadBytes"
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
      function* (event, ordinal, skipUnchangedNode, decoded = false) {
        return (yield* prepareInsert(
          event,
          undefined,
          undefined,
          ordinal,
          skipUnchangedNode,
          decoded && encodesAsDecoded(event),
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
