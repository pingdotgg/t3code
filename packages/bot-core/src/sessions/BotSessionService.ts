import {
  BotId,
  BotSession,
  BotSessionId,
  ProjectId,
  ThreadId,
  type BotGetMainConversationInput,
  type BotListSessionsInput,
  type BotListSessionsResult,
  type BotMainConversation,
  type BotSearchHistoryInput,
  type BotSearchHistoryResult,
  type BotStartNewSessionResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import { ensureBotRegistrySchema } from "../registry/schema.ts";

export class BotSessionStorageError extends Schema.TaggedError<BotSessionStorageError>()(
  "BotSessionStorageError",
  {
    operation: Schema.String,
    entityId: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Bot session storage failed during ${this.operation}.`;
  }
}

export class BotSessionBotNotFoundError extends Schema.TaggedError<BotSessionBotNotFoundError>()(
  "BotSessionBotNotFoundError",
  { botId: Schema.String },
) {
  override get message(): string {
    return "The bot does not exist or has been deleted.";
  }
}

export class BotSessionNotFoundError extends Schema.TaggedError<BotSessionNotFoundError>()(
  "BotSessionNotFoundError",
  { sessionId: Schema.String },
) {
  override get message(): string {
    return "The bot session does not exist.";
  }
}

export class BotSessionBotMismatchError extends Schema.TaggedError<BotSessionBotMismatchError>()(
  "BotSessionBotMismatchError",
  { sessionId: Schema.String, botId: Schema.String },
) {
  override get message(): string {
    return "The bot session belongs to a different bot.";
  }
}

export class BotSessionCursorError extends Schema.TaggedError<BotSessionCursorError>()(
  "BotSessionCursorError",
  {},
) {
  override get message(): string {
    return "The bot session cursor is invalid.";
  }
}

export type BotSessionError =
  | BotSessionStorageError
  | BotSessionBotNotFoundError
  | BotSessionNotFoundError
  | BotSessionBotMismatchError
  | BotSessionCursorError;

export type BotHistoryRole = "user" | "assistant" | "system";

export interface BotStartNewSessionServiceInput {
  readonly botId: BotId;
  readonly threadId: ThreadId;
  readonly title?: string | undefined;
  /** True when rotating in place on an existing thread so the next turn starts a fresh provider context. */
  readonly markPendingFreshContext?: boolean | undefined;
}

export interface BotAttachSideSessionInput {
  readonly botId: BotId;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | undefined;
  readonly title?: string | undefined;
}

export interface BotRegisterReviewSessionInput {
  readonly botId: BotId;
  readonly threadId: ThreadId;
}

export interface BotIndexHistoryTurnInput {
  readonly sessionId: BotSessionId;
  readonly botId: BotId;
  readonly role: BotHistoryRole;
  readonly text: string;
  readonly occurredAt: string;
}

export class BotSessionService extends Context.Service<
  BotSessionService,
  {
    readonly getMainConversation: (
      input: BotGetMainConversationInput,
    ) => Effect.Effect<BotMainConversation, BotSessionError>;
    readonly startNewSession: (
      input: BotStartNewSessionServiceInput,
    ) => Effect.Effect<BotStartNewSessionResult, BotSessionError>;
    readonly attachSideSession: (
      input: BotAttachSideSessionInput,
    ) => Effect.Effect<BotSession, BotSessionError>;
    readonly registerReviewSession: (
      input: BotRegisterReviewSessionInput,
    ) => Effect.Effect<BotSession, BotSessionError>;
    readonly getSessionByThreadId: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<BotSession>, BotSessionError>;
    readonly consumePendingFreshContext: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, BotSessionError>;
    readonly listSessions: (
      input: BotListSessionsInput,
    ) => Effect.Effect<BotListSessionsResult, BotSessionError>;
    readonly indexHistoryTurn: (
      input: BotIndexHistoryTurnInput,
    ) => Effect.Effect<void, BotSessionError>;
    readonly searchHistory: (
      input: BotSearchHistoryInput,
    ) => Effect.Effect<BotSearchHistoryResult, BotSessionError>;
  }
>()("@t3tools/bot-core/sessions/BotSessionService") {}

interface BotSessionRow {
  readonly id: string;
  readonly bot_id: string;
  readonly thread_id: string;
  readonly kind: string;
  readonly project_id: string | null;
  readonly title: string | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly end_reason: string | null;
  readonly pending_fresh_context?: number | null;
}

interface BotSearchRow extends BotSessionRow {
  readonly excerpt: string;
  readonly hit_occurred_at: string;
  readonly rank: number;
}

const decodeBotSession = Schema.decodeUnknownEffect(BotSession);

const mapStorageErrors =
  (operation: string, entityId: string | null) =>
  <A, R>(
    effect: Effect.Effect<A, BotSessionError | SqlError.SqlError | Schema.SchemaError, R>,
  ): Effect.Effect<A, BotSessionError, R> =>
    Effect.catchIf(
      effect,
      (cause): cause is SqlError.SqlError | Schema.SchemaError =>
        SqlError.isSqlError(cause) || Schema.isSchemaError(cause),
      (cause) => Effect.fail(new BotSessionStorageError({ operation, entityId, cause })),
    );

const decodeSessionRow = Effect.fnUntraced(function* (row: BotSessionRow) {
  return yield* decodeBotSession({
    id: row.id,
    botId: row.bot_id,
    threadId: row.thread_id,
    kind: row.kind,
    projectId: row.project_id,
    title: row.title,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    ...(row.pending_fresh_context === 1 ? { pendingFreshContext: true } : {}),
  });
});

const tokenizeSearchQuery = (query: string) =>
  [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])]
    .slice(0, 12)
    .map((token) => token.slice(0, 64));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  yield* ensureBotRegistrySchema();

  const nowIso = Effect.fnUntraced(function* () {
    return DateTime.formatIso(yield* DateTime.now);
  });

  const nextStartedAt = Effect.fnUntraced(function* (botId: BotId) {
    const now = yield* nowIso();
    const rows = yield* sql<{ readonly started_at: string }>`
      SELECT started_at FROM bot_sessions
      WHERE bot_id = ${botId}
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    `;
    const latest = rows[0]?.started_at;
    if (latest !== undefined && latest >= now) {
      return DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(latest), { milliseconds: 1 }));
    }
    return now;
  });

  const requireBot = Effect.fnUntraced(function* (botId: BotId) {
    const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM bot_profiles WHERE id = ${botId} AND deleted_at IS NULL LIMIT 1
    `;
    if (rows[0] === undefined) return yield* new BotSessionBotNotFoundError({ botId });
  });

  const requireSessionRow = Effect.fnUntraced(function* (sessionId: BotSessionId) {
    const rows = yield* sql<BotSessionRow>`
      SELECT * FROM bot_sessions WHERE id = ${sessionId} LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return yield* new BotSessionNotFoundError({ sessionId });
    return row;
  });

  const insertSession = Effect.fnUntraced(function* (session: BotSession) {
    yield* sql`
      INSERT INTO bot_sessions (
        id, bot_id, thread_id, kind, project_id, title, started_at, ended_at, end_reason,
        pending_fresh_context
      ) VALUES (
        ${session.id}, ${session.botId}, ${session.threadId}, ${session.kind},
        ${session.projectId}, ${session.title}, ${session.startedAt}, ${session.endedAt},
        ${session.endReason}, ${session.pendingFreshContext === true ? 1 : 0}
      )
    `;
    return session;
  });

  const newSessionId = Effect.fnUntraced(function* () {
    return BotSessionId.make(yield* random.uuidV4());
  });

  const getMainConversation: BotSessionService["Service"]["getMainConversation"] = Effect.fn(
    "BotSessionService.getMainConversation",
  )(
    function* (input: BotGetMainConversationInput) {
      yield* requireBot(input.botId);
      const rows = yield* sql<BotSessionRow>`
      SELECT * FROM bot_sessions
      WHERE bot_id = ${input.botId} AND kind = 'main'
      ORDER BY started_at ASC, id ASC
    `;
      const sessions = yield* Effect.forEach(rows, (row) => decodeSessionRow(row));
      return {
        botId: input.botId,
        activeSessionId: sessions.find((session) => session.endedAt === null)?.id ?? null,
        sessions,
      };
    },
    (effect, input) => effect.pipe(mapStorageErrors("getMainConversation", input.botId)),
  );

  const startNewSession: BotSessionService["Service"]["startNewSession"] = Effect.fn(
    "BotSessionService.startNewSession",
  )(
    function* (input: BotStartNewSessionServiceInput) {
      yield* requireBot(input.botId);
      const id = yield* newSessionId();
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nextStartedAt(input.botId);
          const activeRows = yield* sql<BotSessionRow>`
          SELECT * FROM bot_sessions
          WHERE bot_id = ${input.botId} AND kind = 'main' AND ended_at IS NULL
          ORDER BY started_at DESC, id DESC
          LIMIT 1
        `;
          let endedSession: BotSession | null = null;
          const activeRow = activeRows[0];
          if (activeRow !== undefined) {
            yield* sql`
            UPDATE bot_sessions
            SET ended_at = ${now}, end_reason = 'new_session', pending_fresh_context = 0
            WHERE id = ${activeRow.id}
          `;
            endedSession = yield* decodeSessionRow({
              ...activeRow,
              ended_at: now,
              end_reason: "new_session",
              pending_fresh_context: 0,
            });
          }
          const session: BotSession = {
            id,
            botId: input.botId,
            threadId: input.threadId,
            kind: "main",
            projectId: null,
            title: input.title ?? null,
            startedAt: now,
            endedAt: null,
            endReason: null,
            ...(input.markPendingFreshContext === true ? { pendingFreshContext: true } : {}),
          };
          yield* insertSession(session);
          return { session, endedSession };
        }),
      );
    },
    (effect, input) => effect.pipe(mapStorageErrors("startNewSession", input.botId)),
  );

  const attachSideSession: BotSessionService["Service"]["attachSideSession"] = Effect.fn(
    "BotSessionService.attachSideSession",
  )(
    function* (input: BotAttachSideSessionInput) {
      yield* requireBot(input.botId);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nextStartedAt(input.botId);
          return yield* insertSession({
            id: yield* newSessionId(),
            botId: input.botId,
            threadId: input.threadId,
            kind: "side",
            projectId: input.projectId ?? null,
            title: input.title ?? null,
            startedAt: now,
            endedAt: null,
            endReason: null,
          });
        }),
      );
    },
    (effect, input) => effect.pipe(mapStorageErrors("attachSideSession", input.botId)),
  );

  const registerReviewSession: BotSessionService["Service"]["registerReviewSession"] = Effect.fn(
    "BotSessionService.registerReviewSession",
  )(
    function* (input: BotRegisterReviewSessionInput) {
      yield* requireBot(input.botId);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nextStartedAt(input.botId);
          return yield* insertSession({
            id: yield* newSessionId(),
            botId: input.botId,
            threadId: input.threadId,
            kind: "review",
            projectId: null,
            title: null,
            startedAt: now,
            endedAt: null,
            endReason: null,
          });
        }),
      );
    },
    (effect, input) => effect.pipe(mapStorageErrors("registerReviewSession", input.botId)),
  );

  const getSessionByThreadId: BotSessionService["Service"]["getSessionByThreadId"] = Effect.fn(
    "BotSessionService.getSessionByThreadId",
  )(
    function* (threadId: ThreadId) {
      const rows = yield* sql<BotSessionRow>`
      SELECT * FROM bot_sessions
      WHERE thread_id = ${threadId}
      ORDER BY (ended_at IS NULL) DESC, started_at DESC, id DESC
      LIMIT 1
    `;
      const row = rows[0];
      return row === undefined
        ? Option.none<BotSession>()
        : Option.some(yield* decodeSessionRow(row));
    },
    (effect, threadId) => effect.pipe(mapStorageErrors("getSessionByThreadId", threadId)),
  );

  const consumePendingFreshContext: BotSessionService["Service"]["consumePendingFreshContext"] =
    Effect.fn("BotSessionService.consumePendingFreshContext")(
      function* (threadId: ThreadId) {
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly id: string }>`
              SELECT id FROM bot_sessions
              WHERE thread_id = ${threadId} AND ended_at IS NULL AND pending_fresh_context = 1
              ORDER BY started_at DESC, id DESC
              LIMIT 1
            `;
            const row = rows[0];
            if (row === undefined) return false;
            yield* sql`
              UPDATE bot_sessions
              SET pending_fresh_context = 0
              WHERE id = ${row.id}
            `;
            return true;
          }),
        );
      },
      (effect, threadId) => effect.pipe(mapStorageErrors("consumePendingFreshContext", threadId)),
    );

  const listSessions: BotSessionService["Service"]["listSessions"] = Effect.fn(
    "BotSessionService.listSessions",
  )(
    function* (input: BotListSessionsInput) {
      if (input.botId !== undefined) yield* requireBot(input.botId);
      const filters: Array<Statement.Fragment> = [
        input.kind === undefined ? sql`kind <> 'review'` : sql`kind = ${input.kind}`,
      ];
      if (input.botId !== undefined) filters.push(sql`bot_id = ${input.botId}`);
      if (input.projectId !== undefined) filters.push(sql`project_id = ${input.projectId}`);
      if (input.includeEnded !== true) filters.push(sql`ended_at IS NULL`);
      if (input.cursor !== undefined) {
        const separator = input.cursor.indexOf("|");
        if (separator <= 0 || separator === input.cursor.length - 1) {
          return yield* new BotSessionCursorError({});
        }
        const startedAt = input.cursor.slice(0, separator);
        const id = input.cursor.slice(separator + 1);
        filters.push(
          sql`(started_at < ${startedAt} OR (started_at = ${startedAt} AND id < ${id}))`,
        );
      }
      const limit = input.limit ?? 50;
      const rows = yield* sql<BotSessionRow>`
      SELECT * FROM bot_sessions
      WHERE ${sql.and(filters)}
      ORDER BY started_at DESC, id DESC
      LIMIT ${limit + 1}
    `;
      const pageRows = rows.slice(0, limit);
      const sessions = yield* Effect.forEach(pageRows, (row) => decodeSessionRow(row));
      const last = sessions.at(-1);
      return {
        sessions,
        nextCursor:
          rows.length > limit && last !== undefined ? `${last.startedAt}|${last.id}` : null,
      };
    },
    mapStorageErrors("listSessions", null),
  );

  const indexHistoryTurn: BotSessionService["Service"]["indexHistoryTurn"] = Effect.fn(
    "BotSessionService.indexHistoryTurn",
  )(
    function* (input: BotIndexHistoryTurnInput) {
      const row = yield* requireSessionRow(input.sessionId);
      if (row.bot_id !== input.botId) {
        return yield* new BotSessionBotMismatchError({
          sessionId: input.sessionId,
          botId: input.botId,
        });
      }
      if (row.kind === "review") return;
      yield* sql`
      INSERT INTO bot_history_entries (session_id, bot_id, role, text, occurred_at)
      VALUES (${input.sessionId}, ${input.botId}, ${input.role}, ${input.text}, ${input.occurredAt})
    `;
    },
    (effect, input) => effect.pipe(mapStorageErrors("indexHistoryTurn", input.sessionId)),
  );

  const searchHistory: BotSessionService["Service"]["searchHistory"] = Effect.fn(
    "BotSessionService.searchHistory",
  )(
    function* (input: BotSearchHistoryInput) {
      const tokens = tokenizeSearchQuery(input.query);
      if (tokens.length === 0) return { hits: [] };
      const matchQuery = tokens.map((token) => `"${token}"`).join(" AND ");
      const filters: Array<Statement.Fragment> = [sql`sessions.kind <> 'review'`];
      if (input.botId !== undefined) {
        yield* requireBot(input.botId);
        filters.push(sql`sessions.bot_id = ${input.botId}`);
      }
      if (input.projectId !== undefined) {
        filters.push(sql`sessions.project_id = ${input.projectId}`);
      }
      const limit = input.limit ?? 50;
      const rows = yield* sql<BotSearchRow>`
      SELECT
        sessions.id,
        sessions.bot_id,
        sessions.thread_id,
        sessions.kind,
        sessions.project_id,
        sessions.title,
        sessions.started_at,
        sessions.ended_at,
        sessions.end_reason,
        COALESCE(snippet(bot_history_fts, 0, '', '', '…', 18), substr(entries.text, 1, 160)) AS excerpt,
        entries.occurred_at AS hit_occurred_at,
        bm25(bot_history_fts) AS rank
      FROM bot_history_fts
      JOIN bot_history_entries AS entries ON entries.id = bot_history_fts.rowid
      JOIN bot_sessions AS sessions ON sessions.id = entries.session_id
      WHERE bot_history_fts MATCH ${matchQuery}
        AND ${sql.and(filters)}
      ORDER BY rank ASC, hit_occurred_at DESC, sessions.id ASC
      LIMIT ${limit}
    `;
      const hits = yield* Effect.forEach(rows, (row) =>
        Effect.map(decodeSessionRow(row), (session) => ({
          session,
          excerpt: row.excerpt,
          occurredAt: row.hit_occurred_at,
        })),
      );
      return { hits };
    },
    mapStorageErrors("searchHistory", null),
  );

  return BotSessionService.of({
    getMainConversation,
    startNewSession,
    attachSideSession,
    registerReviewSession,
    getSessionByThreadId,
    consumePendingFreshContext,
    listSessions,
    indexHistoryTurn,
    searchHistory,
  });
});

export const layer = Layer.effect(BotSessionService, make);
