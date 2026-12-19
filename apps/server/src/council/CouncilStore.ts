import {
  canTransitionCouncilSession,
  type CouncilChangeNotice,
  CouncilEvent,
  CouncilEventId,
  type CouncilEventType,
  CouncilFinding,
  CouncilFindingId,
  CouncilMessage,
  CouncilMessageId,
  CouncilMessageMetadata,
  CouncilParticipant,
  CouncilParticipantId,
  CouncilSession,
  CouncilSessionId,
  type CouncilSessionSnapshot,
  type CouncilSessionStatus,
  type CouncilSubscribeInput,
  type CouncilAddFindingInput,
  type CouncilAddParticipantInput,
  type CouncilAppendMessageInput,
  type CouncilCreateSessionInput,
  type CouncilListFindingsOptions,
  type CouncilListMessagesOptions,
  type CouncilListSessionsOptions,
  type CouncilTransitionSessionInput,
  type CouncilUpdateFindingDispositionInput,
  type CouncilUpdateParticipantStatusInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

export class CouncilSessionNotFoundError extends Schema.TaggedError<CouncilSessionNotFoundError>()(
  "CouncilSessionNotFoundError",
  {
    sessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Council session ${this.sessionId} was not found.`;
  }
}

export class CouncilParticipantNotFoundError extends Schema.TaggedError<CouncilParticipantNotFoundError>()(
  "CouncilParticipantNotFoundError",
  {
    participantId: Schema.String,
  },
) {
  override get message(): string {
    return `Council participant ${this.participantId} was not found.`;
  }
}

export class CouncilFindingNotFoundError extends Schema.TaggedError<CouncilFindingNotFoundError>()(
  "CouncilFindingNotFoundError",
  {
    findingId: Schema.String,
  },
) {
  override get message(): string {
    return `Council finding ${this.findingId} was not found.`;
  }
}

export class CouncilInvalidTransitionError extends Schema.TaggedError<CouncilInvalidTransitionError>()(
  "CouncilInvalidTransitionError",
  {
    sessionId: Schema.String,
    from: Schema.String,
    to: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Council session transition for ${this.sessionId}: ${this.from} -> ${this.to}.`;
  }
}

export const CouncilConflictEntity = Schema.Literals([
  "session",
  "participant",
  "message",
  "finding",
  "event",
]);
export const CouncilConflictReason = Schema.Literals([
  "duplicate_id",
  "idempotency_key",
  "multiple_hosts",
  "cross_session_reference",
  "revision_mismatch",
]);

export class CouncilConflictError extends Schema.TaggedError<CouncilConflictError>()(
  "CouncilConflictError",
  {
    entity: CouncilConflictEntity,
    id: Schema.String,
    reason: CouncilConflictReason,
  },
) {
  override get message(): string {
    return `Council ${this.entity} conflict (${this.reason}) for ${this.id}.`;
  }
}

export class CouncilValidationError extends Schema.TaggedError<CouncilValidationError>()(
  "CouncilValidationError",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Council field ${this.field}: ${this.reason}.`;
  }
}

export class CouncilStorageError extends Schema.TaggedError<CouncilStorageError>()(
  "CouncilStorageError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Council storage failure during ${this.operation}.`;
  }
}

export type CouncilStoreError =
  | CouncilSessionNotFoundError
  | CouncilParticipantNotFoundError
  | CouncilFindingNotFoundError
  | CouncilInvalidTransitionError
  | CouncilConflictError
  | CouncilValidationError
  | CouncilStorageError;

export class CouncilStore extends Context.Service<
  CouncilStore,
  {
    readonly createSession: (
      input: CouncilCreateSessionInput,
    ) => Effect.Effect<CouncilSession, CouncilStoreError>;
    readonly getSession: (
      sessionId: CouncilSessionId,
    ) => Effect.Effect<CouncilSession, CouncilStoreError>;
    readonly getSessionSnapshot: (
      sessionId: CouncilSessionId,
    ) => Effect.Effect<CouncilSessionSnapshot, CouncilStoreError>;
    readonly listSessions: (
      projectId: ProjectId,
      options?: CouncilListSessionsOptions,
    ) => Effect.Effect<ReadonlyArray<CouncilSession>, CouncilStoreError>;
    readonly transitionSession: (
      input: CouncilTransitionSessionInput,
    ) => Effect.Effect<CouncilSession, CouncilStoreError>;
    readonly addParticipant: (
      input: CouncilAddParticipantInput,
    ) => Effect.Effect<CouncilParticipant, CouncilStoreError>;
    readonly getParticipant: (
      participantId: CouncilParticipantId,
    ) => Effect.Effect<CouncilParticipant, CouncilStoreError>;
    readonly listParticipants: (
      sessionId: CouncilSessionId,
    ) => Effect.Effect<ReadonlyArray<CouncilParticipant>, CouncilStoreError>;
    readonly updateParticipantStatus: (
      input: CouncilUpdateParticipantStatusInput,
    ) => Effect.Effect<CouncilParticipant, CouncilStoreError>;
    readonly appendMessage: (
      input: CouncilAppendMessageInput,
    ) => Effect.Effect<CouncilMessage, CouncilStoreError>;
    readonly listMessages: (
      sessionId: CouncilSessionId,
      options?: CouncilListMessagesOptions,
    ) => Effect.Effect<ReadonlyArray<CouncilMessage>, CouncilStoreError>;
    readonly addFinding: (
      input: CouncilAddFindingInput,
    ) => Effect.Effect<CouncilFinding, CouncilStoreError>;
    readonly listFindings: (
      sessionId: CouncilSessionId,
      options?: CouncilListFindingsOptions,
    ) => Effect.Effect<ReadonlyArray<CouncilFinding>, CouncilStoreError>;
    readonly updateFindingDisposition: (
      input: CouncilUpdateFindingDispositionInput,
    ) => Effect.Effect<CouncilFinding, CouncilStoreError>;
    readonly listEvents: (
      sessionId: CouncilSessionId,
      afterSequence?: number,
    ) => Effect.Effect<ReadonlyArray<CouncilEvent>, CouncilStoreError>;
    readonly subscribeChanges: (
      input?: CouncilSubscribeInput,
    ) => Stream.Stream<CouncilChangeNotice>;
  }
>()("t3/council/CouncilStore") {}

interface SessionRow {
  readonly session_id: string;
  readonly project_id: string;
  readonly host_thread_id: string;
  readonly mode: string;
  readonly status: string;
  readonly title: string;
  readonly revision: number;
  readonly failure_reason: string | null;
  readonly idempotency_key: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ParticipantRow {
  readonly participant_id: string;
  readonly session_id: string;
  readonly role: string;
  readonly provider_instance_id: string | null;
  readonly model_id: string | null;
  readonly thread_id: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MessageRow {
  readonly message_id: string;
  readonly session_id: string;
  readonly participant_id: string;
  readonly round: number;
  readonly content: string;
  readonly metadata_json: string | null;
  readonly created_at: string;
}

interface FindingRow {
  readonly finding_id: string;
  readonly session_id: string;
  readonly participant_id: string | null;
  readonly severity: string;
  readonly path: string | null;
  readonly evidence: string;
  readonly proposed_fix: string;
  readonly disposition: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface EventRow {
  readonly event_id: string;
  readonly session_id: string;
  readonly sequence: number;
  readonly event_type: string;
  readonly payload_json: string;
  readonly occurred_at: string;
}

const decodeSession = Schema.decodeUnknownEffect(CouncilSession);
const decodeParticipant = Schema.decodeUnknownEffect(CouncilParticipant);
const decodeMessage = Schema.decodeUnknownEffect(CouncilMessage);
const decodeMessageMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CouncilMessageMetadata),
);
const encodeMessageMetadata = Schema.encodeEffect(Schema.fromJsonString(CouncilMessageMetadata));
const decodeFinding = Schema.decodeUnknownEffect(CouncilFinding);
const decodeEvent = Schema.decodeUnknownEffect(CouncilEvent);
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const encodeJsonUnknown = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const isSessionNotFound = Schema.is(CouncilSessionNotFoundError);
const isParticipantNotFound = Schema.is(CouncilParticipantNotFoundError);
const isFindingNotFound = Schema.is(CouncilFindingNotFoundError);
const isInvalidTransition = Schema.is(CouncilInvalidTransitionError);
const isConflict = Schema.is(CouncilConflictError);
const isValidation = Schema.is(CouncilValidationError);
const isStorage = Schema.is(CouncilStorageError);

const isCouncilStoreError = (error: unknown): error is CouncilStoreError =>
  isSessionNotFound(error) ||
  isParticipantNotFound(error) ||
  isFindingNotFound(error) ||
  isInvalidTransition(error) ||
  isConflict(error) ||
  isValidation(error) ||
  isStorage(error);

const mapStorageError =
  (operation: string) =>
  (cause: unknown): CouncilStoreError =>
    isCouncilStoreError(cause) ? cause : new CouncilStorageError({ operation, cause });

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (typeof left !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => sameJsonValue(item, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(rightRecord, key) && sameJsonValue(leftRecord[key], rightRecord[key]),
    )
  );
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.sliding<CouncilChangeNotice>(256);

  const withPublishedTransaction = <A, E, R>(
    run: (notify: (notice: CouncilChangeNotice) => void) => Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      let pending: CouncilChangeNotice | undefined;
      return sql
        .withTransaction(
          run((notice) => {
            pending = notice;
          }),
        )
        .pipe(
          Effect.tap(() =>
            pending === undefined ? Effect.void : PubSub.publish(changes, pending),
          ),
        );
    });

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const nextId = (prefix: string) => Effect.map(random.uuidV7(), (id) => `${prefix}-${id}`);

  // Internal decoders and event writer share the enclosing service operation's span.
  const toSession = Effect.fnUntraced(function* (row: SessionRow) {
    return yield* decodeSession({
      sessionId: row.session_id,
      projectId: row.project_id,
      hostThreadId: row.host_thread_id,
      mode: row.mode,
      status: row.status,
      title: row.title,
      revision: row.revision,
      failureReason: row.failure_reason,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  });

  const toParticipant = Effect.fnUntraced(function* (row: ParticipantRow) {
    return yield* decodeParticipant({
      participantId: row.participant_id,
      sessionId: row.session_id,
      role: row.role,
      providerInstanceId: row.provider_instance_id,
      modelId: row.model_id,
      threadId: row.thread_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  });

  const toMessage = Effect.fnUntraced(function* (row: MessageRow) {
    const metadata =
      row.metadata_json === null ? null : yield* decodeMessageMetadata(row.metadata_json);
    return yield* decodeMessage({
      messageId: row.message_id,
      sessionId: row.session_id,
      participantId: row.participant_id,
      round: row.round,
      content: row.content,
      metadata,
      createdAt: row.created_at,
    });
  });

  const toFinding = Effect.fnUntraced(function* (row: FindingRow) {
    return yield* decodeFinding({
      findingId: row.finding_id,
      sessionId: row.session_id,
      participantId: row.participant_id,
      severity: row.severity,
      path: row.path,
      evidence: row.evidence,
      proposedFix: row.proposed_fix,
      disposition: row.disposition,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  });

  const toEvent = Effect.fnUntraced(function* (row: EventRow) {
    const payload = yield* decodeJsonUnknown(row.payload_json);
    return yield* decodeEvent({
      eventId: row.event_id,
      sessionId: row.session_id,
      sequence: row.sequence,
      type: row.event_type,
      payload,
      occurredAt: row.occurred_at,
    });
  });

  const findSessionRow = Effect.fnUntraced(function* (sessionId: string) {
    const rows = yield* sql<SessionRow>`
      SELECT
        session_id,
        project_id,
        host_thread_id,
        mode,
        status,
        title,
        revision,
        failure_reason,
        idempotency_key,
        created_at,
        updated_at
      FROM council_sessions
      WHERE session_id = ${sessionId}
    `;
    return rows[0];
  });

  const findParticipantRow = Effect.fnUntraced(function* (participantId: string) {
    const rows = yield* sql<ParticipantRow>`
      SELECT
        participant_id,
        session_id,
        role,
        provider_instance_id,
        model_id,
        thread_id,
        status,
        created_at,
        updated_at
      FROM council_participants
      WHERE participant_id = ${participantId}
    `;
    return rows[0];
  });

  const findFindingRow = Effect.fnUntraced(function* (findingId: string) {
    const rows = yield* sql<FindingRow>`
      SELECT
        finding_id,
        session_id,
        participant_id,
        severity,
        path,
        evidence,
        proposed_fix,
        disposition,
        created_at,
        updated_at
      FROM council_findings
      WHERE finding_id = ${findingId}
    `;
    return rows[0];
  });

  const findEventRow = Effect.fnUntraced(function* (eventId: string) {
    const rows = yield* sql<EventRow>`
      SELECT event_id, session_id, sequence, event_type, payload_json, occurred_at
      FROM council_events
      WHERE event_id = ${eventId}
    `;
    return rows[0];
  });

  const requireSessionRow = Effect.fnUntraced(function* (sessionId: string) {
    const row = yield* findSessionRow(sessionId);
    if (row === undefined) {
      return yield* new CouncilSessionNotFoundError({ sessionId });
    }
    return row;
  });

  const appendEvent = Effect.fnUntraced(function* (params: {
    readonly eventId?: CouncilEventId | undefined;
    readonly sessionId: string;
    readonly eventType: CouncilEventType;
    readonly payload: Schema.Json;
    readonly occurredAt: string;
  }) {
    const eventId = params.eventId ?? CouncilEventId.make(yield* nextId("cevt"));
    const existing = yield* findEventRow(eventId);
    if (existing !== undefined) {
      return yield* new CouncilConflictError({
        entity: "event",
        id: eventId,
        reason: "duplicate_id",
      });
    }
    const payloadJson = yield* encodeJsonUnknown(params.payload);
    // BEGIN IMMEDIATE + NodeSqliteClient's writer semaphore serialize sequence allocation per session.
    const [seqRow] = yield* sql<{ readonly next_sequence: number }>`
      SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence
      FROM council_events
      WHERE session_id = ${params.sessionId}
    `;
    const sequence = seqRow?.next_sequence ?? 1;
    yield* sql`
      INSERT INTO council_events (event_id, session_id, sequence, event_type, payload_json, occurred_at)
      VALUES (${eventId}, ${params.sessionId}, ${sequence}, ${params.eventType}, ${payloadJson}, ${params.occurredAt})
    `;
    return sequence;
  });

  const ensureIdempotentEvent = Effect.fnUntraced(function* (params: {
    readonly eventId: string;
    readonly sessionId: string;
    readonly eventType: CouncilEventType;
    readonly expectedPayload: Schema.Json;
  }) {
    const existing = yield* findEventRow(params.eventId);
    if (existing === undefined) return false;
    const payload = yield* decodeJsonUnknown(existing.payload_json);
    if (
      existing.session_id === params.sessionId &&
      existing.event_type === params.eventType &&
      sameJsonValue(payload, params.expectedPayload)
    ) {
      return true;
    }
    return yield* new CouncilConflictError({
      entity: "event",
      id: params.eventId,
      reason: "duplicate_id",
    });
  });

  const hostMatches = (
    row: ParticipantRow,
    expected: NonNullable<CouncilCreateSessionInput["initialHost"]>,
  ) =>
    row.role === "host" &&
    (expected.participantId === undefined || row.participant_id === expected.participantId) &&
    row.provider_instance_id === (expected.providerInstanceId ?? null) &&
    row.model_id === (expected.modelId ?? null) &&
    row.thread_id === (expected.threadId ?? null);

  const queryParticipants = Effect.fnUntraced(function* (sessionId: string) {
    const rows = yield* sql<ParticipantRow>`
      SELECT
        participant_id,
        session_id,
        role,
        provider_instance_id,
        model_id,
        thread_id,
        status,
        created_at,
        updated_at
      FROM council_participants
      WHERE session_id = ${sessionId}
      ORDER BY created_at ASC, rowid ASC
    `;
    return yield* Effect.forEach(rows, toParticipant);
  });

  const queryMessages = Effect.fnUntraced(function* (
    sessionId: string,
    options?: CouncilListMessagesOptions,
  ) {
    const round = options?.round;
    const participantId = options?.participantId;
    const limit = options?.limit;
    const rows = yield* sql<MessageRow>`
      SELECT message_id, session_id, participant_id, round, content, metadata_json, created_at
      FROM council_messages
      WHERE session_id = ${sessionId}
        ${round === undefined ? sql`` : sql`AND round = ${round}`}
        ${participantId === undefined ? sql`` : sql`AND participant_id = ${participantId}`}
      ORDER BY created_at ASC, rowid ASC
      ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
    `;
    return yield* Effect.forEach(rows, toMessage);
  });

  const queryFindings = Effect.fnUntraced(function* (
    sessionId: string,
    options?: CouncilListFindingsOptions,
  ) {
    const severity = options?.severity;
    const disposition = options?.disposition;
    const limit = options?.limit;
    const rows = yield* sql<FindingRow>`
      SELECT
        finding_id,
        session_id,
        participant_id,
        severity,
        path,
        evidence,
        proposed_fix,
        disposition,
        created_at,
        updated_at
      FROM council_findings
      WHERE session_id = ${sessionId}
        ${severity === undefined ? sql`` : sql`AND severity = ${severity}`}
        ${disposition === undefined ? sql`` : sql`AND disposition = ${disposition}`}
      ORDER BY created_at ASC, rowid ASC
      ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
    `;
    return yield* Effect.forEach(rows, toFinding);
  });

  const createSession = Effect.fn("CouncilStore.createSession")(function* (
    input: CouncilCreateSessionInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const normalizedKey = input.idempotencyKey ?? null;
        const matchesExisting = Effect.fnUntraced(function* (
          row: SessionRow,
          reason: "duplicate_id" | "idempotency_key",
          conflictId: string,
        ) {
          const coreMatches =
            row.project_id === input.projectId &&
            row.host_thread_id === input.hostThreadId &&
            row.mode === input.mode &&
            row.title === input.title &&
            row.idempotency_key === normalizedKey &&
            (input.sessionId === undefined || row.session_id === input.sessionId);
          if (!coreMatches) {
            return yield* new CouncilConflictError({ entity: "session", id: conflictId, reason });
          }
          if (input.initialHost !== undefined) {
            const hosts = yield* sql<ParticipantRow>`
                SELECT
                  participant_id, session_id, role, provider_instance_id, model_id,
                  thread_id, status, created_at, updated_at
                FROM council_participants
                WHERE session_id = ${row.session_id} AND role = 'host'
              `;
            if (hosts[0] === undefined || !hostMatches(hosts[0], input.initialHost)) {
              return yield* new CouncilConflictError({
                entity: "session",
                id: conflictId,
                reason,
              });
            }
          }
          return yield* toSession(row);
        });

        if (input.sessionId !== undefined) {
          const existing = yield* findSessionRow(input.sessionId);
          if (existing !== undefined) {
            return yield* matchesExisting(existing, "duplicate_id", input.sessionId);
          }
        }
        if (normalizedKey !== null) {
          const [existingByKey] = yield* sql<SessionRow>`
              SELECT
                session_id, project_id, host_thread_id, mode, status, title, revision,
                failure_reason, idempotency_key, created_at, updated_at
              FROM council_sessions
              WHERE project_id = ${input.projectId} AND idempotency_key = ${normalizedKey}
            `;
          if (existingByKey !== undefined) {
            return yield* matchesExisting(existingByKey, "idempotency_key", normalizedKey);
          }
        }

        const sessionId = input.sessionId ?? CouncilSessionId.make(yield* nextId("csess"));
        const now = yield* nowIso;
        yield* sql`
            INSERT INTO council_sessions (
              session_id, project_id, host_thread_id, mode, status, title,
              revision, failure_reason, idempotency_key, created_at, updated_at
            )
            VALUES (
              ${sessionId}, ${input.projectId}, ${input.hostThreadId}, ${input.mode}, 'created',
              ${input.title}, 1, NULL, ${normalizedKey}, ${now}, ${now}
            )
          `;
        const sessionSequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId,
          eventType: "session.created",
          payload: {
            sessionId,
            projectId: input.projectId,
            hostThreadId: input.hostThreadId,
            mode: input.mode,
            title: input.title,
          },
          occurredAt: now,
        });
        notify({ projectId: input.projectId, sessionId, sequence: sessionSequence });

        if (input.initialHost !== undefined) {
          const host = input.initialHost;
          const participantId =
            host.participantId ?? CouncilParticipantId.make(yield* nextId("cpart"));
          const existingHost = yield* findParticipantRow(participantId);
          if (existingHost !== undefined) {
            return yield* new CouncilConflictError({
              entity: "participant",
              id: participantId,
              reason: "duplicate_id",
            });
          }
          const status = host.status ?? "pending";
          yield* sql`
              INSERT INTO council_participants (
                participant_id, session_id, role, provider_instance_id, model_id,
                thread_id, status, created_at, updated_at
              )
              VALUES (
                ${participantId}, ${sessionId}, 'host',
                ${host.providerInstanceId ?? null}, ${host.modelId ?? null},
                ${host.threadId ?? null}, ${status}, ${now}, ${now}
              )
            `;
          const hostSequence = yield* appendEvent({
            eventId: input.hostEventId,
            sessionId,
            eventType: "participant.created",
            payload: {
              participantId,
              role: "host",
              providerInstanceId: host.providerInstanceId ?? null,
              modelId: host.modelId ?? null,
              threadId: host.threadId ?? null,
              status,
            },
            occurredAt: now,
          });
          notify({ projectId: input.projectId, sessionId, sequence: hostSequence });
        }

        const created = yield* requireSessionRow(sessionId);
        return yield* toSession(created);
      }),
    ).pipe(Effect.mapError(mapStorageError("createSession")));
  });

  const getSession = Effect.fn("CouncilStore.getSession")(function* (sessionId: CouncilSessionId) {
    return yield* requireSessionRow(sessionId).pipe(
      Effect.flatMap(toSession),
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("getSession")),
    );
  });

  const getSessionSnapshot = Effect.fn("CouncilStore.getSessionSnapshot")(function* (
    sessionId: CouncilSessionId,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const session = yield* toSession(yield* requireSessionRow(sessionId));
          const participants = yield* queryParticipants(sessionId);
          const messages = yield* queryMessages(sessionId);
          const findings = yield* queryFindings(sessionId);
          const [seqRow] = yield* sql<{ readonly latest_sequence: number }>`
            SELECT COALESCE(MAX(sequence), 0) AS latest_sequence
            FROM council_events
            WHERE session_id = ${sessionId}
          `;
          return {
            session,
            participants,
            messages,
            findings,
            latestEventSequence: seqRow?.latest_sequence ?? 0,
          } satisfies CouncilSessionSnapshot;
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError("getSessionSnapshot")));
  });

  const listSessions = Effect.fn("CouncilStore.listSessions")(function* (
    projectId: ProjectId,
    options?: CouncilListSessionsOptions,
  ) {
    const status = options?.status;
    const hostThreadId = options?.hostThreadId;
    const limit = options?.limit;
    return yield* sql<SessionRow>`
      SELECT
        session_id, project_id, host_thread_id, mode, status, title, revision,
        failure_reason, idempotency_key, created_at, updated_at
      FROM council_sessions
      WHERE project_id = ${projectId}
        ${status === undefined ? sql`` : sql`AND status = ${status}`}
        ${hostThreadId === undefined ? sql`` : sql`AND host_thread_id = ${hostThreadId}`}
      ORDER BY updated_at DESC, session_id ASC
      ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toSession)),
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("listSessions")),
    );
  });

  const transitionSession = Effect.fn("CouncilStore.transitionSession")(function* (
    input: CouncilTransitionSessionInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const current = yield* requireSessionRow(input.sessionId);
        const nextFailureReason =
          input.failureReason !== undefined ? input.failureReason : current.failure_reason;

        if (input.eventId !== undefined) {
          const replayed = yield* ensureIdempotentEvent({
            eventId: input.eventId,
            sessionId: input.sessionId,
            eventType: "session.status_changed",
            expectedPayload: {
              toStatus: input.toStatus,
              failureReason: nextFailureReason,
            },
          });
          if (replayed) {
            return yield* toSession(current);
          }
        }

        if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
          return yield* new CouncilConflictError({
            entity: "session",
            id: input.sessionId,
            reason: "revision_mismatch",
          });
        }

        const from = current.status as CouncilSessionStatus;
        if (!canTransitionCouncilSession(from, input.toStatus)) {
          return yield* new CouncilInvalidTransitionError({
            sessionId: input.sessionId,
            from,
            to: input.toStatus,
          });
        }

        const nextRevision = current.revision + 1;
        const now = yield* nowIso;
        const updated = yield* sql<SessionRow>`
            UPDATE council_sessions
            SET
              status = ${input.toStatus},
              failure_reason = ${nextFailureReason},
              revision = ${nextRevision},
              updated_at = ${now}
            WHERE session_id = ${input.sessionId} AND revision = ${current.revision}
            RETURNING
              session_id, project_id, host_thread_id, mode, status, title, revision,
              failure_reason, idempotency_key, created_at, updated_at
          `;
        if (updated[0] === undefined) {
          return yield* new CouncilConflictError({
            entity: "session",
            id: input.sessionId,
            reason: "revision_mismatch",
          });
        }

        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: input.sessionId,
          eventType: "session.status_changed",
          payload: {
            toStatus: input.toStatus,
            failureReason: nextFailureReason,
          },
          occurredAt: now,
        });
        const transitioned = yield* toSession(updated[0]);
        notify({
          projectId: transitioned.projectId,
          sessionId: transitioned.sessionId,
          sequence,
        });
        return transitioned;
      }),
    ).pipe(Effect.mapError(mapStorageError("transitionSession")));
  });

  const addParticipant = Effect.fn("CouncilStore.addParticipant")(function* (
    input: CouncilAddParticipantInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const providerInstanceId = input.providerInstanceId ?? null;
        const modelId = input.modelId ?? null;
        const threadId = input.threadId ?? null;
        const status = input.status ?? "pending";

        if (input.participantId !== undefined) {
          const existing = yield* findParticipantRow(input.participantId);
          if (existing !== undefined) {
            if (existing.session_id !== input.sessionId) {
              return yield* new CouncilConflictError({
                entity: "participant",
                id: input.participantId,
                reason: "cross_session_reference",
              });
            }
            const matches =
              existing.role === input.role &&
              existing.provider_instance_id === providerInstanceId &&
              existing.model_id === modelId &&
              existing.thread_id === threadId &&
              (input.status === undefined || existing.status === input.status);
            if (!matches) {
              return yield* new CouncilConflictError({
                entity: "participant",
                id: input.participantId,
                reason: "duplicate_id",
              });
            }
            return yield* toParticipant(existing);
          }
        }

        const sessionRow = yield* requireSessionRow(input.sessionId);

        if (input.role === "host") {
          const [existingHost] = yield* sql<{ readonly participant_id: string }>`
              SELECT participant_id FROM council_participants
              WHERE session_id = ${input.sessionId} AND role = 'host'
            `;
          if (existingHost !== undefined) {
            return yield* new CouncilConflictError({
              entity: "participant",
              id: input.sessionId,
              reason: "multiple_hosts",
            });
          }
        }

        const participantId =
          input.participantId ?? CouncilParticipantId.make(yield* nextId("cpart"));
        const now = yield* nowIso;
        yield* sql`
            INSERT INTO council_participants (
              participant_id, session_id, role, provider_instance_id, model_id,
              thread_id, status, created_at, updated_at
            )
            VALUES (
              ${participantId}, ${input.sessionId}, ${input.role}, ${providerInstanceId},
              ${modelId}, ${threadId}, ${status}, ${now}, ${now}
            )
          `;
        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: input.sessionId,
          eventType: "participant.created",
          payload: {
            participantId,
            role: input.role,
            providerInstanceId,
            modelId,
            threadId,
            status,
          },
          occurredAt: now,
        });
        notify({
          projectId: sessionRow.project_id as ProjectId,
          sessionId: input.sessionId,
          sequence,
        });
        const created = yield* findParticipantRow(participantId);
        return yield* toParticipant(created!);
      }),
    ).pipe(Effect.mapError(mapStorageError("addParticipant")));
  });

  const getParticipant = Effect.fn("CouncilStore.getParticipant")(function* (
    participantId: CouncilParticipantId,
  ) {
    return yield* Effect.gen(function* () {
      const row = yield* findParticipantRow(participantId);
      if (row === undefined) {
        return yield* new CouncilParticipantNotFoundError({ participantId });
      }
      return yield* toParticipant(row);
    }).pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError("getParticipant")));
  });

  const listParticipants = Effect.fn("CouncilStore.listParticipants")(function* (
    sessionId: CouncilSessionId,
  ) {
    return yield* queryParticipants(sessionId).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("listParticipants")),
    );
  });

  const updateParticipantStatus = Effect.fn("CouncilStore.updateParticipantStatus")(function* (
    input: CouncilUpdateParticipantStatusInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const current = yield* findParticipantRow(input.participantId);
        if (current === undefined) {
          return yield* new CouncilParticipantNotFoundError({
            participantId: input.participantId,
          });
        }
        if (input.sessionId !== undefined && current.session_id !== input.sessionId) {
          return yield* new CouncilConflictError({
            entity: "participant",
            id: input.participantId,
            reason: "cross_session_reference",
          });
        }
        if (input.eventId !== undefined) {
          const replayed = yield* ensureIdempotentEvent({
            eventId: input.eventId,
            sessionId: current.session_id,
            eventType: "participant.status_changed",
            expectedPayload: {
              participantId: input.participantId,
              status: input.status,
            },
          });
          if (replayed) {
            return yield* toParticipant(current);
          }
        }

        const now = yield* nowIso;
        const [updated] = yield* sql<ParticipantRow>`
            UPDATE council_participants
            SET status = ${input.status}, updated_at = ${now}
            WHERE participant_id = ${input.participantId}
            RETURNING
              participant_id, session_id, role, provider_instance_id, model_id,
              thread_id, status, created_at, updated_at
          `;
        const sessionRow = yield* requireSessionRow(current.session_id);
        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: current.session_id,
          eventType: "participant.status_changed",
          payload: {
            participantId: input.participantId,
            status: input.status,
          },
          occurredAt: now,
        });
        const participant = yield* toParticipant(updated!);
        notify({
          projectId: sessionRow.project_id as ProjectId,
          sessionId: participant.sessionId,
          sequence,
        });
        return participant;
      }),
    ).pipe(Effect.mapError(mapStorageError("updateParticipantStatus")));
  });

  const appendMessage = Effect.fn("CouncilStore.appendMessage")(function* (
    input: CouncilAppendMessageInput,
  ) {
    if (!Number.isInteger(input.round) || input.round < 0) {
      return yield* new CouncilValidationError({
        field: "round",
        reason: "must be a non-negative integer",
      });
    }
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const incomingMetadata = input.metadata ?? null;
        if (input.messageId !== undefined) {
          const [existing] = yield* sql<MessageRow>`
              SELECT message_id, session_id, participant_id, round, content, metadata_json, created_at
              FROM council_messages
              WHERE message_id = ${input.messageId}
            `;
          if (existing !== undefined) {
            const existingMetadata =
              existing.metadata_json === null
                ? null
                : yield* decodeMessageMetadata(existing.metadata_json);
            const matches =
              existing.session_id === input.sessionId &&
              existing.participant_id === input.participantId &&
              existing.round === input.round &&
              existing.content === input.content &&
              sameJsonValue(existingMetadata, incomingMetadata);
            if (!matches) {
              return yield* new CouncilConflictError({
                entity: "message",
                id: input.messageId,
                reason: "duplicate_id",
              });
            }
            return yield* toMessage(existing);
          }
        }

        const sessionRow = yield* requireSessionRow(input.sessionId);
        const participant = yield* findParticipantRow(input.participantId);
        if (participant === undefined) {
          return yield* new CouncilParticipantNotFoundError({
            participantId: input.participantId,
          });
        }
        if (participant.session_id !== input.sessionId) {
          return yield* new CouncilConflictError({
            entity: "message",
            id: input.participantId,
            reason: "cross_session_reference",
          });
        }

        const messageId = input.messageId ?? CouncilMessageId.make(yield* nextId("cmsg"));
        const metadataJson =
          incomingMetadata === null ? null : yield* encodeMessageMetadata(incomingMetadata);
        const now = yield* nowIso;
        yield* sql`
            INSERT INTO council_messages (
              message_id, session_id, participant_id, round, content, metadata_json, created_at
            )
            VALUES (
              ${messageId}, ${input.sessionId}, ${input.participantId}, ${input.round},
              ${input.content}, ${metadataJson}, ${now}
            )
          `;
        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: input.sessionId,
          eventType: "message.created",
          payload: {
            messageId,
            participantId: input.participantId,
            round: input.round,
          },
          occurredAt: now,
        });
        notify({
          projectId: sessionRow.project_id as ProjectId,
          sessionId: input.sessionId,
          sequence,
        });
        const [created] = yield* sql<MessageRow>`
            SELECT message_id, session_id, participant_id, round, content, metadata_json, created_at
            FROM council_messages
            WHERE message_id = ${messageId}
          `;
        return yield* toMessage(created!);
      }),
    ).pipe(Effect.mapError(mapStorageError("appendMessage")));
  });

  const listMessages = Effect.fn("CouncilStore.listMessages")(function* (
    sessionId: CouncilSessionId,
    options?: CouncilListMessagesOptions,
  ) {
    return yield* queryMessages(sessionId, options).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("listMessages")),
    );
  });

  const addFinding = Effect.fn("CouncilStore.addFinding")(function* (
    input: CouncilAddFindingInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const participantId = input.participantId ?? null;
        const path = input.path ?? null;

        if (input.findingId !== undefined) {
          const existing = yield* findFindingRow(input.findingId);
          if (existing !== undefined) {
            const matches =
              existing.session_id === input.sessionId &&
              existing.participant_id === participantId &&
              existing.severity === input.severity &&
              existing.path === path &&
              existing.evidence === input.evidence &&
              existing.proposed_fix === input.proposedFix;
            if (!matches) {
              return yield* new CouncilConflictError({
                entity: "finding",
                id: input.findingId,
                reason: "duplicate_id",
              });
            }
            return yield* toFinding(existing);
          }
        }

        const sessionRow = yield* requireSessionRow(input.sessionId);
        if (participantId !== null) {
          const participant = yield* findParticipantRow(participantId);
          if (participant === undefined) {
            return yield* new CouncilParticipantNotFoundError({ participantId });
          }
          if (participant.session_id !== input.sessionId) {
            return yield* new CouncilConflictError({
              entity: "finding",
              id: participantId,
              reason: "cross_session_reference",
            });
          }
        }

        const findingId = input.findingId ?? CouncilFindingId.make(yield* nextId("cfnd"));
        const now = yield* nowIso;
        yield* sql`
            INSERT INTO council_findings (
              finding_id, session_id, participant_id, severity, path,
              evidence, proposed_fix, disposition, created_at, updated_at
            )
            VALUES (
              ${findingId}, ${input.sessionId}, ${participantId}, ${input.severity},
              ${path}, ${input.evidence}, ${input.proposedFix}, 'pending', ${now}, ${now}
            )
          `;
        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: input.sessionId,
          eventType: "finding.created",
          payload: {
            findingId,
            participantId,
            severity: input.severity,
            path,
            disposition: "pending",
          },
          occurredAt: now,
        });
        notify({
          projectId: sessionRow.project_id as ProjectId,
          sessionId: input.sessionId,
          sequence,
        });
        const created = yield* findFindingRow(findingId);
        return yield* toFinding(created!);
      }),
    ).pipe(Effect.mapError(mapStorageError("addFinding")));
  });

  const listFindings = Effect.fn("CouncilStore.listFindings")(function* (
    sessionId: CouncilSessionId,
    options?: CouncilListFindingsOptions,
  ) {
    return yield* queryFindings(sessionId, options).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("listFindings")),
    );
  });

  const updateFindingDisposition = Effect.fn("CouncilStore.updateFindingDisposition")(function* (
    input: CouncilUpdateFindingDispositionInput,
  ) {
    return yield* withPublishedTransaction((notify) =>
      Effect.gen(function* () {
        const current = yield* findFindingRow(input.findingId);
        if (current === undefined) {
          return yield* new CouncilFindingNotFoundError({ findingId: input.findingId });
        }
        if (input.sessionId !== undefined && current.session_id !== input.sessionId) {
          return yield* new CouncilConflictError({
            entity: "finding",
            id: input.findingId,
            reason: "cross_session_reference",
          });
        }
        if (input.eventId !== undefined) {
          const replayed = yield* ensureIdempotentEvent({
            eventId: input.eventId,
            sessionId: current.session_id,
            eventType: "finding.disposition_changed",
            expectedPayload: {
              findingId: input.findingId,
              disposition: input.disposition,
            },
          });
          if (replayed) {
            return yield* toFinding(current);
          }
        }

        const now = yield* nowIso;
        const [updated] = yield* sql<FindingRow>`
            UPDATE council_findings
            SET disposition = ${input.disposition}, updated_at = ${now}
            WHERE finding_id = ${input.findingId}
            RETURNING
              finding_id, session_id, participant_id, severity, path,
              evidence, proposed_fix, disposition, created_at, updated_at
          `;
        const sessionRow = yield* requireSessionRow(current.session_id);
        const sequence = yield* appendEvent({
          eventId: input.eventId,
          sessionId: current.session_id,
          eventType: "finding.disposition_changed",
          payload: {
            findingId: input.findingId,
            disposition: input.disposition,
          },
          occurredAt: now,
        });
        const finding = yield* toFinding(updated!);
        notify({
          projectId: sessionRow.project_id as ProjectId,
          sessionId: finding.sessionId,
          sequence,
        });
        return finding;
      }),
    ).pipe(Effect.mapError(mapStorageError("updateFindingDisposition")));
  });

  const listEvents = Effect.fn("CouncilStore.listEvents")(function* (
    sessionId: CouncilSessionId,
    afterSequence = 0,
  ) {
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      return yield* new CouncilValidationError({
        field: "afterSequence",
        reason: "must be a non-negative integer",
      });
    }
    return yield* sql<EventRow>`
      SELECT event_id, session_id, sequence, event_type, payload_json, occurred_at
      FROM council_events
      WHERE session_id = ${sessionId} AND sequence > ${afterSequence}
      ORDER BY sequence ASC
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toEvent)),
      NodeSqliteClient.readOnly,
      Effect.mapError(mapStorageError("listEvents")),
    );
  });

  const subscribeChanges = (input?: CouncilSubscribeInput) =>
    Stream.fromPubSub(changes).pipe(
      Stream.filter(
        (notice) =>
          (input?.projectId === undefined || notice.projectId === input.projectId) &&
          (input?.sessionId === undefined || notice.sessionId === input.sessionId),
      ),
    );

  return CouncilStore.of({
    createSession,
    getSession,
    getSessionSnapshot,
    listSessions,
    transitionSession,
    addParticipant,
    getParticipant,
    listParticipants,
    updateParticipantStatus,
    appendMessage,
    listMessages,
    addFinding,
    listFindings,
    updateFindingDisposition,
    listEvents,
    subscribeChanges,
  });
});

export const layer = Layer.effect(CouncilStore, make);
