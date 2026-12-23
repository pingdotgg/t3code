import {
  InboxError,
  type InboxDoneInput,
  type InboxOutboxAction,
  type InboxOutboxEntry,
} from "@t3tools/contracts/inbox";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

type PendingAction = Omit<InboxOutboxAction, "action">;

interface OutboxRow {
  readonly account_id: string;
  readonly thread_id: string;
  readonly updated_at: string;
  readonly repository: string | null;
  readonly number: number | null;
  readonly created_at: number;
  readonly attempts: number;
  readonly retry_at: number | null;
  readonly reason: InboxError["reason"] | null;
}

function target(row: OutboxRow) {
  return {
    threadId: row.thread_id,
    updatedAt: row.updated_at,
    ...(row.repository !== null && { repository: row.repository }),
    ...(row.number !== null && { number: row.number }),
  };
}

function retryDelay(reason: InboxError["reason"], attempts: number) {
  if (reason === "account-changed" || reason === "denied" || attempts >= 8) return null;
  const base = reason === "rate-limited" ? 60_000 : 5_000;
  return Math.min(base * 2 ** (attempts - 1), 15 * 60_000);
}

export const make = Effect.fn("InboxOutbox.make")(function* (
  deliver: (input: InboxDoneInput) => Effect.Effect<void, InboxError>,
  onChange: (accountId: string, completed?: InboxDoneInput) => Effect.Effect<void, InboxError>,
) {
  const sql = yield* SqlClient.SqlClient;
  const wake = yield* Queue.sliding<void>(1);
  const list = Effect.fn("InboxOutbox.list")(
    function* (accountId: string) {
      const rows = yield* sql<OutboxRow>`
        SELECT * FROM github_inbox_outbox
        WHERE account_id = ${accountId}
        ORDER BY created_at, thread_id
      `;
      return rows.map((row): InboxOutboxEntry => ({
        ...target(row),
        createdAt: row.created_at,
        attempts: row.attempts,
        retryAt: row.retry_at,
        ...(row.reason !== null && { reason: row.reason }),
      }));
    },
    Effect.mapError((cause) => new InboxError({ reason: "failed", cause })),
  );

  const changed = Effect.fn("InboxOutbox.changed")(function* (accountId: string) {
    yield* Queue.offer(wake, undefined);
    yield* onChange(accountId);
  });

  const done = Effect.fn("InboxOutbox.done")(function* (input: InboxDoneInput) {
    if (!input.updatedAt || !Number.isFinite(Date.parse(input.updatedAt))) {
      return yield* new InboxError({ reason: "failed" });
    }
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO github_inbox_outbox
        (account_id, thread_id, updated_at, repository, number, created_at, retry_at)
      SELECT ${input.expectedAccountId}, ${input.threadId}, ${input.updatedAt},
             ${input.repository ?? null}, ${input.number ?? null}, ${now}, ${now}
      WHERE NOT EXISTS (
        SELECT 1 FROM github_inbox_done
        WHERE account_id = ${input.expectedAccountId} AND thread_id = ${input.threadId}
          AND julianday(updated_at) >= julianday(${input.updatedAt})
      )
      ON CONFLICT(account_id, thread_id) DO UPDATE SET
        updated_at = excluded.updated_at, repository = excluded.repository,
        number = excluded.number, created_at = excluded.created_at,
        attempts = 0, retry_at = excluded.retry_at, reason = NULL
      WHERE julianday(github_inbox_outbox.updated_at) IS NULL
         OR julianday(excluded.updated_at) > julianday(github_inbox_outbox.updated_at)
    `.pipe(Effect.mapError((cause) => new InboxError({ reason: "failed", cause })));
    yield* changed(input.expectedAccountId);
  }, Effect.uninterruptible);

  const retry = Effect.fn("InboxOutbox.retry")(function* (input: PendingAction) {
    const now = yield* Clock.currentTimeMillis;
    const updated = yield* sql`
      UPDATE github_inbox_outbox SET retry_at = ${now}, attempts = 0, reason = NULL
      WHERE account_id = ${input.expectedAccountId} AND thread_id = ${input.threadId}
        AND updated_at = ${input.updatedAt} AND reason IS NOT NULL
        AND (reason <> 'rate-limited' OR retry_at IS NULL OR retry_at <= ${now})
      RETURNING thread_id
    `.pipe(Effect.mapError((cause) => new InboxError({ reason: "failed", cause })));
    if (updated.length) yield* changed(input.expectedAccountId);
  }, Effect.uninterruptible);

  const discard = Effect.fn("InboxOutbox.discard")(function* (input: PendingAction) {
    const removed = yield* sql`
      DELETE FROM github_inbox_outbox
      WHERE account_id = ${input.expectedAccountId} AND thread_id = ${input.threadId}
        AND updated_at = ${input.updatedAt} AND (attempts = 0 OR reason IS NOT NULL)
      RETURNING thread_id
    `.pipe(Effect.mapError((cause) => new InboxError({ reason: "failed", cause })));
    // Only an unclaimed action can be discarded without racing its completion receipt.
    if (!removed.length) return yield* new InboxError({ reason: "failed" });
    yield* changed(input.expectedAccountId);
  }, Effect.uninterruptible);

  const drainOne = Effect.fn("InboxOutbox.drainOne")(function* () {
    const now = yield* Clock.currentTimeMillis;
    // A lease prevents concurrent delivery while still allowing recovery after a crash.
    const lease = now + 120_000;
    const [row] = yield* sql<OutboxRow>`
      UPDATE github_inbox_outbox SET attempts = attempts + 1, retry_at = ${lease}, reason = NULL
      WHERE (account_id, thread_id) = (
        SELECT account_id, thread_id FROM github_inbox_outbox
        WHERE retry_at <= ${now} ORDER BY retry_at, created_at LIMIT 1
      )
      RETURNING *
    `;
    if (!row) {
      const [next] = yield* sql<{ due: number | null }>`
        SELECT MIN(retry_at) AS due FROM github_inbox_outbox WHERE retry_at IS NOT NULL
      `;
      if (next?.due == null) yield* Queue.take(wake);
      else yield* Queue.take(wake).pipe(Effect.timeoutOption(Math.max(0, next.due - now)));
      return;
    }
    const input = { ...target(row), expectedAccountId: row.account_id };
    // A missing version selects the legacy GitHub mutation. Never replay an unversioned row.
    const validVersion = Number.isFinite(Date.parse(row.updated_at));
    const result = validVersion
      ? yield* deliver(input).pipe(Effect.result)
      : Result.fail(new InboxError({ reason: "failed" }));
    // A later Done for the same thread may have replaced this version during the request.
    const claim = sql`account_id = ${row.account_id} AND thread_id = ${row.thread_id}
                     AND updated_at = ${row.updated_at} AND retry_at = ${lease}`;
    if (Result.isFailure(result)) {
      const { reason } = result.failure;
      const delay = validVersion ? retryDelay(reason, row.attempts) : null;
      const next =
        delay === null
          ? null
          : Math.max((yield* Clock.currentTimeMillis) + delay, result.failure.retryAt ?? 0);
      yield* sql`
        UPDATE github_inbox_outbox SET retry_at = ${next}, reason = ${reason} WHERE ${claim}
      `;
      yield* onChange(row.account_id);
    } else {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const removed =
              yield* sql`DELETE FROM github_inbox_outbox WHERE ${claim} RETURNING thread_id`;
            if (removed.length) yield* onChange(row.account_id, input);
          }),
        )
        .pipe(Effect.uninterruptible);
    }
    yield* Effect.sleep("1 second");
  });

  yield* drainOne().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () =>
        Effect.logWarning("Inbox delivery interrupted. Retrying the durable queue.").pipe(
          Effect.andThen(Effect.sleep("5 seconds")),
        ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return { done, list, retry, discard };
});
