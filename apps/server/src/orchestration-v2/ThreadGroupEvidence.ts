import {
  EnvironmentId,
  THREAD_GROUP_EXCERPT_LENGTH,
  ThreadId,
  type ThreadGroupEvidence,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { nonPlaceholderMessageCondition } from "./messageSearchIndex.ts";

// Enough of a message to cut an excerpt from, so a long paste is never read whole.
const READ_LENGTH = 2_000;
const RECENT_REQUESTS = 6;
// The newest received messages read per thread. An older sender still counts when it is among them.
const RECEIVED_MESSAGES = 200;
const SENDERS = 12;
// A shorter request is a bare continuation ("continue", "yes, do that").
const SUBSTANTIVE_LENGTH = 24;

const Request = Schema.Struct({ threadId: ThreadId });
const TextRow = Schema.Struct({ text: Schema.NullOr(Schema.String) });
const SenderRow = Schema.Struct({
  text: Schema.NullOr(Schema.String),
  senderThreadId: Schema.NullOr(Schema.String),
  linkedEnvironmentId: Schema.NullOr(Schema.String),
  linkedThreadId: Schema.NullOr(Schema.String),
});

/** A message as one line of prose: no code blocks, no markup noise, cut on a whole character. */
function threadGroupExcerpt(text: string | null, length = THREAD_GROUP_EXCERPT_LENGTH) {
  const prose = (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/<[a-z_-]+>[\s\S]*?<\/[a-z_-]+>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(prose);
  return characters.length > length ? `${characters.slice(0, length - 1).join("")}…` : prose;
}

/**
 * Reads what Organize needs from each thread's stored conversation: a few bounded rows per
 * thread, whether or not a client has ever opened it. Nothing here joins the sidebar sync.
 */
export const makeThreadGroupEvidence = (sql: SqlClient.SqlClient) => {
  const messageText = sql.literal(
    `substr(COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')), 1, ${READ_LENGTH})`,
  );
  // What a person or another agent asked for. Notices, compactions and workflow scripts are not.
  const request = sql`
    messages.role = 'user'
    AND json_valid(messages.payload_json)
    AND json_type(messages.payload_json, '$.notification') IS NULL
    AND json_type(messages.payload_json, '$.idleCompaction') IS NULL
    AND json_extract(messages.payload_json, '$.workflowScript') IS NOT 1
    AND ${nonPlaceholderMessageCondition(sql)}
  `;
  const from = sql`
    FROM orchestration_v2_projection_messages AS messages
    INNER JOIN orchestration_v2_projection_threads AS threads
      ON threads.thread_id = messages.thread_id
  `;
  const live = sql`threads.deleted_at IS NULL`;

  const exists = SqlSchema.findAll({
    Request,
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ threadId }) => sql`
      SELECT threads.thread_id AS id
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id = ${threadId} AND ${live}
    `,
  });
  const firstRequest = SqlSchema.findAll({
    Request,
    Result: TextRow,
    execute: ({ threadId }) => sql`
      SELECT ${messageText} AS text ${from}
      WHERE messages.thread_id = ${threadId} AND ${live} AND ${request}
      ORDER BY messages.created_at, messages.message_id
      LIMIT 1
    `,
  });
  const recentRequests = SqlSchema.findAll({
    Request,
    Result: TextRow,
    execute: ({ threadId }) => sql`
      SELECT ${messageText} AS text ${from}
      WHERE messages.thread_id = ${threadId} AND ${live} AND ${request}
      ORDER BY messages.created_at DESC, messages.message_id DESC
      LIMIT ${RECENT_REQUESTS}
    `,
  });
  const lastOutcome = SqlSchema.findAll({
    Request,
    Result: TextRow,
    execute: ({ threadId }) => sql`
      SELECT ${messageText} AS text ${from}
      WHERE messages.thread_id = ${threadId} AND ${live}
        AND messages.role = 'assistant'
        AND messages.streaming = 0
        AND json_valid(messages.payload_json)
        AND trim(json_extract(messages.payload_json, '$.text')) <> ''
      ORDER BY messages.created_at DESC, messages.message_id DESC
      LIMIT 1
    `,
  });
  const received = SqlSchema.findAll({
    Request,
    Result: SenderRow,
    execute: ({ threadId }) => sql`
      SELECT
        ${messageText} AS text,
        json_extract(messages.payload_json, '$.senderThreadId') AS "senderThreadId",
        json_extract(messages.payload_json, '$.linkedSender.environmentId') AS "linkedEnvironmentId",
        json_extract(messages.payload_json, '$.linkedSender.threadId') AS "linkedThreadId"
      ${from}
      WHERE messages.thread_id = ${threadId} AND ${live}
        AND messages.role = 'user'
        AND json_valid(messages.payload_json)
        AND (
          json_type(messages.payload_json, '$.senderThreadId') IS 'text'
          OR json_type(messages.payload_json, '$.linkedSender.threadId') IS 'text'
        )
      ORDER BY messages.created_at DESC, messages.message_id DESC
      LIMIT ${RECEIVED_MESSAGES}
    `,
  });

  const readThread = Effect.fn("ThreadGroupEvidence.readThread")(function* (threadId: ThreadId) {
    if ((yield* exists({ threadId })).length === 0) return [];
    const goal = threadGroupExcerpt((yield* firstRequest({ threadId }))[0]?.text ?? null);
    const latest = (yield* recentRequests({ threadId }))
      .map((row) => threadGroupExcerpt(row.text))
      .find((excerpt) => excerpt.length >= SUBSTANTIVE_LENGTH && excerpt !== goal);
    const outcome = threadGroupExcerpt((yield* lastOutcome({ threadId }))[0]?.text ?? null);
    const senders = new Map<string, ThreadGroupEvidence["senders"][number]>();
    for (const row of yield* received({ threadId })) {
      // A linked sender is a thread in another environment. A local one has only its id.
      const sender = row.linkedThreadId ?? row.senderThreadId;
      if (!sender) continue;
      const environmentId = row.linkedThreadId ? row.linkedEnvironmentId : null;
      const key = `${environmentId ?? ""}\n${sender}`;
      const excerpt = threadGroupExcerpt(row.text);
      const known = senders.get(key);
      senders.set(key, {
        ...(environmentId ? { environmentId: EnvironmentId.make(environmentId) } : {}),
        threadId: ThreadId.make(sender),
        count: (known?.count ?? 0) + 1,
        // The newest message that says something: a status ping tells the model nothing.
        ...(known?.text
          ? { text: known.text }
          : excerpt.length >= SUBSTANTIVE_LENGTH
            ? { text: excerpt }
            : {}),
      });
    }
    return [
      {
        threadId,
        ...(goal ? { goal } : {}),
        ...(latest ? { request: latest } : {}),
        ...(outcome ? { outcome } : {}),
        senders: [...senders.values()].slice(0, SENDERS),
      } satisfies ThreadGroupEvidence,
    ];
  });

  return Effect.fn("ThreadGroupEvidence.read")(function* (threadIds: ReadonlyArray<ThreadId>) {
    const threads = yield* Effect.forEach([...new Set(threadIds)], readThread).pipe(
      sql.withTransaction,
      NodeSqliteClient.readOnly,
    );
    return { threads: threads.flat() };
  });
};
