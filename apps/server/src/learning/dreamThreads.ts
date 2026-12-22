import { IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

class DreamThreadsError extends Schema.TaggedError<DreamThreadsError>()("DreamThreadsError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Your threads could not be read from the database.";
  }
}

const DreamThread = Schema.Struct({ id: ThreadId, projectId: ProjectId, title: Schema.String });
export type DreamThread = typeof DreamThread.Type;

export type DreamItem =
  /** Written by the person at the keyboard. */
  | {
      readonly type: "user";
      readonly messageId: string;
      readonly text: string;
      readonly observedAt: IsoDateTime;
    }
  /** In the user role, but sent by an agent, a schedule, a webhook or a guest. */
  | { readonly type: "automated"; readonly text: string }
  | { readonly type: "assistant"; readonly text: string }
  | {
      readonly type: "command";
      readonly itemId: string;
      readonly command: string;
      readonly output: string;
      readonly outcome: "succeeded" | "failed" | "stopped";
      readonly observedAt: IsoDateTime;
    };

const DreamItemRow = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["user_message", "assistant_message", "command_execution"]),
  status: Schema.String,
  observedAt: IsoDateTime,
  messageId: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  output: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Int),
  outputIndicatesFailure: Schema.NullOr(Schema.Int),
  byUser: Schema.Int,
});

const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(DreamThread));
const decodeItemRows = Schema.decodeUnknownEffect(Schema.Array(DreamItemRow));

interface DreamWindow {
  readonly start: IsoDateTime;
  readonly end: IsoDateTime;
}

/**
 * Threads with activity after `start`: any kind and archived ones too, but not deleted ones.
 * Naming every project lets SQLite use the index on project and time.
 */
export const listDreamThreads = Effect.fn("DreamThreads.list")(
  (sql: SqlClient.SqlClient, window: DreamWindow) =>
    sql`
      SELECT thread_id AS "id", project_id AS "projectId", title
      FROM orchestration_v2_projection_threads
      WHERE project_id IN (SELECT DISTINCT project_id FROM orchestration_v2_projection_threads)
        AND updated_at > ${window.start} AND deleted_at IS NULL
      ORDER BY created_at, thread_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap(decodeThreads),
      Effect.mapError((cause) => new DreamThreadsError({ cause })),
    ),
);

/** The two ends of a long value, wider than what is shown, so a secret is whole when masked. */
const ends = (path: string, head: number, tail: number) => {
  const value = `json_extract(item.payload_json, '${path}')`;
  return `CASE WHEN length(${value}) > ${head + tail}
    THEN substr(${value}, 1, ${head}) || char(10) || substr(${value}, -${tail}) ELSE ${value} END`;
};

/**
 * What finished in the window, in the thread's order. Sessions imported from outside T3 Code are
 * left out: their items have no run, in a thread marked as imported.
 */
export const readDreamItems = Effect.fn("DreamThreads.items")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  window: DreamWindow,
) {
  const rows = yield* sql`
    SELECT item.turn_item_id AS "id", item.type, item.status, item.updated_at AS "observedAt",
      json_extract(item.payload_json, '$.messageId') AS "messageId",
      ${sql.literal(`CASE item.type
        WHEN 'command_execution' THEN ${ends("$.input", 4_000, 1_000)}
        WHEN 'user_message' THEN ${ends("$.text", 40_000, 20_000)}
        ELSE ${ends("$.text", 4_000, 4_000)}
      END`)} AS "text",
      ${sql.literal(ends("$.output", 4_000, 5_000))} AS "output",
      json_extract(item.payload_json, '$.exitCode') AS "exitCode",
      json_extract(item.payload_json, '$.outputIndicatesFailure') AS "outputIndicatesFailure",
      (
        json_extract(item.payload_json, '$.createdBy') IS 'user'
        AND json_extract(item.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(item.payload_json, '$.senderThreadId') IS NULL
        AND json_extract(item.payload_json, '$.linkedSender') IS NULL
        AND json_extract(item.payload_json, '$.idleCompaction') IS NULL
        AND json_extract(item.payload_json, '$.workflowScript') IS NOT 1
        AND json_extract(item.payload_json, '$.context.guest') IS NULL
      ) AS "byUser"
    FROM orchestration_v2_projection_turn_items AS item
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    WHERE item.thread_id = ${threadId}
      AND item.type IN ('user_message', 'assistant_message', 'command_execution')
      AND item.status NOT IN ('pending', 'running', 'waiting')
      AND item.updated_at > ${window.start} AND item.updated_at <= ${window.end}
      AND json_valid(item.payload_json)
      AND NOT (
        item.run_id IS NULL
        AND json_extract(thread.payload_json, '$.historyOrigin') IS 'v1_import'
      )
    ORDER BY item.ordinal, item.turn_item_id
  `.pipe(
    // A long thread takes a while to read, and the writer connection must stay free meanwhile.
    NodeSqliteClient.readOnly,
    Effect.flatMap(decodeItemRows),
    Effect.mapError((cause) => new DreamThreadsError({ cause })),
  );
  return rows.map((row): DreamItem => {
    const text = row.text ?? "";
    if (row.type === "command_execution") {
      const output = row.output ?? "";
      const failed =
        row.status === "failed" ||
        commandIndicatesFailure({
          exitCode: row.exitCode ?? undefined,
          outputIndicatesFailure: row.outputIndicatesFailure === 1,
          output,
        });
      return {
        type: "command",
        itemId: row.id,
        command: text,
        output,
        outcome: failed ? "failed" : row.status === "completed" ? "succeeded" : "stopped",
        observedAt: row.observedAt,
      };
    }
    if (row.type === "assistant_message") return { type: "assistant", text };
    return row.byUser === 1
      ? {
          type: "user",
          messageId: row.messageId ?? row.id,
          text: stripAttachmentOnlyBootstrapPrompt(text),
          observedAt: row.observedAt,
        }
      : { type: "automated", text };
  });
});
