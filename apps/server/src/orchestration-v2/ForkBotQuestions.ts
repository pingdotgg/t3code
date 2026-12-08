import {
  type ForkBotQuestion,
  type ForkBotQuestionsResult,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeQuestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(OrchestrationV2UserInputQuestion)),
);
const decodeContext = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

interface QuestionRow {
  readonly threadId: ForkBotQuestion["threadId"];
  readonly botId: string;
  readonly requestId: ForkBotQuestion["requestId"];
  readonly createdAt: string;
  readonly capability: string | null;
  readonly questions: string | null;
  readonly context: string | null;
}

/**
 * Fork: every open picker on a live bot thread, for the one view that answers them all. The
 * questions stay out of thread shells; only this view reads them.
 */
export const makeForkBotQuestions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.gen(function* () {
    const rows = yield* sql<QuestionRow>`
      SELECT
        r.thread_id AS "threadId",
        json_extract(t.payload_json, '$.botId') AS "botId",
        r.runtime_request_id AS "requestId",
        r.created_at AS "createdAt",
        json_extract(r.payload_json, '$.responseCapability.type') AS capability,
        json_extract(i.payload_json, '$.questions') AS questions,
        (
          SELECT json_group_array(text) FROM (
            SELECT CASE c.type
              WHEN 'assistant_message' THEN (
                SELECT json_extract(m.payload_json, '$.text')
                FROM orchestration_v2_projection_messages m
                WHERE m.message_id = json_extract(c.payload_json, '$.messageId')
              )
              ELSE json_extract(c.payload_json, '$.input.message')
            END AS text
            FROM orchestration_v2_projection_turn_items c
            WHERE c.thread_id = r.thread_id
              AND c.ordinal < i.ordinal
              -- Since the user's last turn or answer: a bot splits long context across messages.
              AND c.ordinal > COALESCE((
                SELECT MAX(b.ordinal)
                FROM orchestration_v2_projection_turn_items b
                WHERE b.thread_id = r.thread_id
                  AND b.ordinal < i.ordinal
                  AND b.type IN ('user_message', 'user_input_request')
              ), -1)
              AND (
                c.type = 'assistant_message'
                OR (
                  c.type = 'dynamic_tool'
                  AND json_extract(c.payload_json, '$.toolName') LIKE '%send_to_user'
                )
              )
            ORDER BY c.ordinal
          ) WHERE text IS NOT NULL AND trim(text) <> ''
        ) AS context
      FROM orchestration_v2_projection_runtime_requests r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      JOIN orchestration_v2_projection_turn_items i
        ON i.provider_turn_id = r.provider_turn_id
        AND i.type = 'user_input_request'
        AND json_extract(i.payload_json, '$.requestId') = r.runtime_request_id
      WHERE r.status = 'pending'
        AND r.kind = 'user_input'
        AND t.archived_at IS NULL
        AND t.deleted_at IS NULL
        AND json_extract(t.payload_json, '$.botId') IS NOT NULL
      ORDER BY r.created_at
    `;
    const questions = rows.flatMap((row): ForkBotQuestion[] => {
      const decoded = Option.getOrUndefined(decodeQuestions(row.questions ?? "[]"));
      if (decoded === undefined || decoded.length === 0) return [];
      return [
        {
          threadId: row.threadId,
          botId: row.botId,
          requestId: row.requestId,
          createdAt: row.createdAt,
          questions: decoded,
          responseCapability:
            row.capability === "live" || row.capability === "message"
              ? row.capability
              : "not_resumable",
          context: Option.getOrElse(decodeContext(row.context ?? "[]"), () => []),
        },
      ];
    });
    return { questions } satisfies ForkBotQuestionsResult;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("bots: questions read failed", { cause }).pipe(
        Effect.as({ questions: [] } satisfies ForkBotQuestionsResult),
      ),
    ),
  );
});
