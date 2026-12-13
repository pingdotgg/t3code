import {
  type ForkBotDraft,
  type ForkBotQuestion,
  type ForkBotQuestionsResult,
  ForkCommaDraftPlatform,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeQuestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(OrchestrationV2UserInputQuestion)),
);
const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodePlatform = Schema.decodeUnknownOption(ForkCommaDraftPlatform);
const strings = (json: string | null) =>
  Option.getOrElse(decodeStrings(json ?? "[]"), (): string[] => []);

interface QuestionRow {
  readonly threadId: ForkBotQuestion["threadId"];
  readonly botId: string;
  readonly requestId: ForkBotQuestion["requestId"];
  readonly createdAt: string;
  readonly capability: string | null;
  readonly questions: string | null;
  readonly context: string | null;
}

interface DraftRow {
  readonly threadId: ForkBotDraft["threadId"];
  readonly botId: string;
  readonly turnItemId: ForkBotDraft["turnItemId"];
  readonly createdAt: string | null;
  readonly context: string | null;
  readonly conversationId: string | null;
  readonly platform: string | null;
  readonly recipientName: string | null;
  readonly recipientAddress: string | null;
  readonly subject: string | null;
  readonly text: string | null;
  readonly attachments: string | null;
  readonly url: string | null;
}

/**
 * Fork: open questions across threads and Comma drafts, for the one view that answers
 * them all. The questions stay out of thread shells; only this view reads them.
 */
export const makeForkBotQuestions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // What the bot said before turn item `i`: its messages and `send_to_user` text since the user's
  // last turn or answer, as a JSON array. A bot splits long context across messages.
  const contextBeforeItem = sql`(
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
      WHERE c.thread_id = i.thread_id
        AND c.ordinal < i.ordinal
        AND c.ordinal > COALESCE((
          SELECT MAX(b.ordinal)
          FROM orchestration_v2_projection_turn_items b
          WHERE b.thread_id = i.thread_id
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
  )`;
  const readQuestions = Effect.gen(function* () {
    const rows = yield* sql<QuestionRow>`
      SELECT
        r.thread_id AS "threadId",
        COALESCE(json_extract(t.payload_json, '$.botId'), 'thread:' || t.thread_id) AS "botId",
        r.runtime_request_id AS "requestId",
        r.created_at AS "createdAt",
        json_extract(r.payload_json, '$.responseCapability.type') AS capability,
        json_extract(i.payload_json, '$.questions') AS questions,
        CASE WHEN json_extract(i.payload_json, '$.questions[0].forkRevision') IS NOT NULL
          OR json_extract(t.payload_json, '$.botId') IS NULL THEN '[]'
          ELSE ${contextBeforeItem} END AS context
      FROM orchestration_v2_projection_runtime_requests r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      JOIN orchestration_v2_projection_turn_items i
        ON i.thread_id = r.thread_id AND i.node_id = r.node_id
        AND i.type = 'user_input_request'
        AND json_extract(i.payload_json, '$.requestId') = r.runtime_request_id
      WHERE r.status = 'pending'
        AND r.kind = 'user_input'
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND (json_extract(t.payload_json, '$.botId') IS NOT NULL OR json_extract(r.payload_json, '$.responseCapability.type') = 'message')
      ORDER BY r.created_at
    `;
    return rows.flatMap((row): ForkBotQuestion[] => {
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
          context: strings(row.context),
        },
      ];
    });
  });

  const readDrafts = Effect.gen(function* () {
    // Restrict the lookup to the Comma card id range before reading draft bodies.
    const rows = yield* sql<DraftRow>`
      SELECT
        i.thread_id AS "threadId",
        COALESCE(json_extract(t.payload_json, '$.botId'), 'thread:' || t.thread_id) AS "botId",
        i.turn_item_id AS "turnItemId",
        json_extract(i.payload_json, '$.startedAt') AS "createdAt",
        CASE WHEN json_extract(t.payload_json, '$.botId') IS NULL THEN '[]' ELSE ${contextBeforeItem} END AS context,
        json_extract(i.payload_json, '$.conversationId') AS "conversationId",
        json_extract(i.payload_json, '$.platform') AS platform,
        json_extract(i.payload_json, '$.recipientName') AS "recipientName",
        json_extract(i.payload_json, '$.recipientAddress') AS "recipientAddress",
        json_extract(i.payload_json, '$.subject') AS subject,
        json_extract(i.payload_json, '$.text') AS text,
        json_extract(i.payload_json, '$.attachments') AS attachments,
        json_extract(i.payload_json, '$.url') AS url
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON t.thread_id=i.thread_id
      WHERE i.turn_item_id GLOB 'comma-draft:*' AND i.type = 'comma_draft'
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=i.run_id AND r.status='rolled_back')
        AND json_extract(i.payload_json, '$.draftStatus') = 'open'
      ORDER BY i.ordinal
    `;
    return rows.flatMap((row): ForkBotDraft[] => {
      const platform = Option.getOrUndefined(decodePlatform(row.platform));
      if (
        platform === undefined ||
        row.createdAt === null ||
        !row.conversationId ||
        row.text === null ||
        row.url === null
      ) {
        return [];
      }
      return [
        {
          threadId: row.threadId,
          botId: row.botId,
          turnItemId: row.turnItemId,
          createdAt: row.createdAt,
          context: strings(row.context),
          conversationId: row.conversationId,
          platform,
          recipientName: row.recipientName ?? "",
          recipientAddress: row.recipientAddress ?? "",
          ...(row.subject === null ? {} : { subject: row.subject }),
          text: row.text,
          attachments: strings(row.attachments),
          url: row.url,
        },
      ];
    });
  });

  const secretThreads = sql<{ threadId: ForkBotQuestion["threadId"] }>`
    SELECT DISTINCT i.thread_id AS "threadId"
    FROM orchestration_v2_projection_turn_items i
    JOIN orchestration_v2_projection_runs r ON r.run_id=i.run_id AND r.thread_id=i.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=i.thread_id
    WHERE i.status='waiting' AND json_extract(i.payload_json,'$.secretStatus')='pending'
      AND i.type='secret_request' AND r.status IN ('preparing','starting','running','waiting')
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
  `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
  return Effect.all({ questions: readQuestions, drafts: readDrafts, secretThreads }).pipe(
    Effect.map((result) => result satisfies ForkBotQuestionsResult),
    Effect.catchCause((cause) =>
      Effect.logWarning("bots: questions read failed", { cause }).pipe(
        Effect.as({
          questions: [],
          drafts: [],
          secretThreads: [],
        } satisfies ForkBotQuestionsResult),
      ),
    ),
  );
});
