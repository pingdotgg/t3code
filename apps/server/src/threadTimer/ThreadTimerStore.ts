import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { formatPassiveTimerLine, type ThreadTimerRecord } from "./ThreadTimerLogic.ts";

export class ThreadTimerStoreError extends Schema.TaggedError<ThreadTimerStoreError>()(
  "ThreadTimerStoreError",
  {
    operation: Schema.String,
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread timer store ${this.operation} failed.`;
  }
}

interface ThreadTimerRow {
  readonly thread_id: string;
  readonly start_epoch_ms: number;
  readonly deadline_epoch_ms: number;
  readonly budget_seconds: number;
  readonly label: string | null;
  readonly paused_remaining_seconds: number | null;
  readonly expired_notified_at_ms: number | null;
  readonly updated_at_ms: number;
}

function rowToRecord(row: ThreadTimerRow): ThreadTimerRecord {
  return {
    threadId: ThreadId.make(row.thread_id),
    startEpochMs: row.start_epoch_ms,
    deadlineEpochMs: row.deadline_epoch_ms,
    budgetSeconds: row.budget_seconds,
    label: row.label,
    pausedRemainingSeconds: row.paused_remaining_seconds,
    expiredNotifiedAtMs: row.expired_notified_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export class ThreadTimerStore extends Context.Service<
  ThreadTimerStore,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadTimerRecord | null, ThreadTimerStoreError>;
    readonly upsert: (
      record: ThreadTimerRecord,
    ) => Effect.Effect<ThreadTimerRecord, ThreadTimerStoreError>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<boolean, ThreadTimerStoreError>;
    readonly listUnnotified: () => Effect.Effect<
      ReadonlyArray<ThreadTimerRecord>,
      ThreadTimerStoreError
    >;
    readonly listAll: () => Effect.Effect<ReadonlyArray<ThreadTimerRecord>, ThreadTimerStoreError>;
    readonly markExpiredNotified: (input: {
      readonly threadId: ThreadId;
      readonly startEpochMs: number;
      readonly notifiedAtMs: number;
    }) => Effect.Effect<boolean, ThreadTimerStoreError>;
  }
>()("t3/threadTimer/ThreadTimerStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_timers (
      thread_id TEXT PRIMARY KEY,
      start_epoch_ms INTEGER NOT NULL,
      deadline_epoch_ms INTEGER NOT NULL,
      budget_seconds INTEGER NOT NULL,
      label TEXT,
      paused_remaining_seconds INTEGER,
      expired_notified_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL
    )
  `.pipe(Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "init", cause })));

  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_timers_unnotified_deadline_idx
    ON thread_timers(deadline_epoch_ms)
    WHERE expired_notified_at_ms IS NULL
  `.pipe(Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "init_index", cause })));

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(thread_timers)
  `.pipe(Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "init_info", cause })));
  if (!columns.some((column) => column.name === "paused_remaining_seconds")) {
    yield* sql`
      ALTER TABLE thread_timers ADD COLUMN paused_remaining_seconds INTEGER
    `.pipe(
      Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "init_migrate", cause })),
    );
  }

  const get: ThreadTimerStore["Service"]["get"] = Effect.fn("ThreadTimerStore.get")(
    function* (threadId) {
      const rows = yield* sql<ThreadTimerRow>`
      SELECT
        thread_id,
        start_epoch_ms,
        deadline_epoch_ms,
        budget_seconds,
        label,
        paused_remaining_seconds,
        expired_notified_at_ms,
        updated_at_ms
      FROM thread_timers
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(
        Effect.mapError(
          (cause) => new ThreadTimerStoreError({ operation: "get", threadId, cause }),
        ),
      );
      const row = rows[0];
      return row ? rowToRecord(row) : null;
    },
  );

  const upsert: ThreadTimerStore["Service"]["upsert"] = Effect.fn("ThreadTimerStore.upsert")(
    function* (record) {
      yield* sql`
        INSERT INTO thread_timers (
          thread_id,
          start_epoch_ms,
          deadline_epoch_ms,
          budget_seconds,
          label,
          paused_remaining_seconds,
          expired_notified_at_ms,
          updated_at_ms
        ) VALUES (
          ${record.threadId},
          ${record.startEpochMs},
          ${record.deadlineEpochMs},
          ${record.budgetSeconds},
          ${record.label},
          ${record.pausedRemainingSeconds},
          ${record.expiredNotifiedAtMs},
          ${record.updatedAtMs}
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          start_epoch_ms = excluded.start_epoch_ms,
          deadline_epoch_ms = excluded.deadline_epoch_ms,
          budget_seconds = excluded.budget_seconds,
          label = excluded.label,
          paused_remaining_seconds = excluded.paused_remaining_seconds,
          expired_notified_at_ms = excluded.expired_notified_at_ms,
          updated_at_ms = excluded.updated_at_ms
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ThreadTimerStoreError({ operation: "upsert", threadId: record.threadId, cause }),
        ),
      );
      return record;
    },
  );

  const clear: ThreadTimerStore["Service"]["clear"] = Effect.fn("ThreadTimerStore.clear")(
    function* (threadId) {
      const existing = yield* get(threadId);
      if (existing === null) {
        return false;
      }
      yield* sql`
        DELETE FROM thread_timers
        WHERE thread_id = ${threadId}
      `.pipe(
        Effect.mapError(
          (cause) => new ThreadTimerStoreError({ operation: "clear", threadId, cause }),
        ),
      );
      return true;
    },
  );

  const listUnnotified: ThreadTimerStore["Service"]["listUnnotified"] = Effect.fn(
    "ThreadTimerStore.listUnnotified",
  )(function* () {
    const rows = yield* sql<ThreadTimerRow>`
      SELECT
        thread_id,
        start_epoch_ms,
        deadline_epoch_ms,
        budget_seconds,
        label,
        paused_remaining_seconds,
        expired_notified_at_ms,
        updated_at_ms
      FROM thread_timers
      WHERE expired_notified_at_ms IS NULL AND paused_remaining_seconds IS NULL
      ORDER BY deadline_epoch_ms ASC
    `.pipe(
      Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "listUnnotified", cause })),
    );
    return rows.map(rowToRecord);
  });

  const listAll: ThreadTimerStore["Service"]["listAll"] = Effect.fn("ThreadTimerStore.listAll")(
    function* () {
      const rows = yield* sql<ThreadTimerRow>`
      SELECT
        thread_id,
        start_epoch_ms,
        deadline_epoch_ms,
        budget_seconds,
        label,
        paused_remaining_seconds,
        expired_notified_at_ms,
        updated_at_ms
      FROM thread_timers
      ORDER BY updated_at_ms DESC
    `.pipe(Effect.mapError((cause) => new ThreadTimerStoreError({ operation: "listAll", cause })));
      return rows.map(rowToRecord);
    },
  );

  const markExpiredNotified: ThreadTimerStore["Service"]["markExpiredNotified"] = Effect.fn(
    "ThreadTimerStore.markExpiredNotified",
  )(function* (input) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      UPDATE thread_timers
      SET
        expired_notified_at_ms = ${input.notifiedAtMs},
        updated_at_ms = ${input.notifiedAtMs}
      WHERE thread_id = ${input.threadId}
        AND start_epoch_ms = ${input.startEpochMs}
        AND expired_notified_at_ms IS NULL
      RETURNING thread_id
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ThreadTimerStoreError({
            operation: "markExpiredNotified",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
    return rows.length > 0;
  });

  return ThreadTimerStore.of({
    get,
    upsert,
    clear,
    listUnnotified,
    listAll,
    markExpiredNotified,
  });
});

export const layer = Layer.effect(ThreadTimerStore, make);

export const passiveLineFromOption = Effect.fn("ThreadTimerStore.passiveLineFromOption")(function* (
  storeOpt: Option.Option<ThreadTimerStore["Service"]>,
  threadId: ThreadId,
  overrideNowMs?: number,
) {
  if (Option.isNone(storeOpt)) {
    return null;
  }
  const record = yield* storeOpt.value.get(threadId).pipe(Effect.orElseSucceed(() => null));
  if (record === null) {
    return null;
  }
  const nowMs = overrideNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
  return formatPassiveTimerLine(record, nowMs);
});

export const passiveLineForThread = Effect.fn("ThreadTimerStore.passiveLineForThread")(function* (
  threadId: ThreadId,
  overrideNowMs?: number,
) {
  const storeOpt = yield* Effect.serviceOption(ThreadTimerStore);
  return yield* passiveLineFromOption(storeOpt, threadId, overrideNowMs);
});
