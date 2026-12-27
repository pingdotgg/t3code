import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PipelineFeishuConfig, PipelineFeishuTicket } from "@t3tools/contracts/pipelineFeishu";
import { FeishuAttachments, type FeishuInbound } from "@t3tools/contracts/pipelineFeishuProtocol";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const ConfigRow = Schema.Struct({
  ...PipelineFeishuConfig.fields,
  relayToken: Schema.NullOr(Schema.fromJsonString(PipelineFeishuConfig.fields.relayToken)),
  autoReadOnlyReply: Schema.BooleanFromBit,
  replyInThread: Schema.BooleanFromBit,
  notifyOnNeedsYou: Schema.BooleanFromBit,
});
const TicketRow = Schema.Struct({
  ...PipelineFeishuTicket.fields,
  attachments: Schema.fromJsonString(FeishuAttachments),
});
const decodeConfig = Schema.decodeUnknownEffect(ConfigRow);
const decodeTicket = Schema.decodeUnknownEffect(TicketRow);
const encodeAttachments = Schema.encodeSync(TicketRow.fields.attachments);

const defaultConfig: PipelineFeishuConfig = {
  relayUrl: null,
  relayToken: null,
  projectId: null,
  autoReadOnlyReply: true,
  replyInThread: true,
  notifyOnNeedsYou: false,
};

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql`
    id, message_id AS messageId, chat_id AS chatId, chat_type AS chatType, sender_id AS senderId,
    sender_name AS senderName, text, attachments_json AS attachments, status, reply_text AS replyText,
    project_id AS projectId, spawned_thread_id AS spawnedThreadId, created_at AS createdAt,
    updated_at AS updatedAt
  `;

  const config = Effect.fn("FeishuStore.config")(function* () {
    const [row] = yield* sql`
      SELECT relay_url AS relayUrl, project_id AS projectId,
        CASE WHEN relay_token_provider IS NULL THEN NULL ELSE
          json_object('provider', relay_token_provider, 'reference', relay_token_reference) END AS relayToken,
        auto_read_only_reply AS autoReadOnlyReply, reply_in_thread AS replyInThread,
        notify_on_needs_you AS notifyOnNeedsYou
      FROM pipeline_feishu_config WHERE singleton = 1
    `;
    return row ? yield* decodeConfig(row) : defaultConfig;
  });

  const setConfig = Effect.fn("FeishuStore.setConfig")(function* (input: PipelineFeishuConfig) {
    yield* sql`
      INSERT INTO pipeline_feishu_config (
        singleton, relay_url, relay_token_provider, relay_token_reference, project_id,
        auto_read_only_reply, reply_in_thread, notify_on_needs_you
      ) VALUES (
        1, ${input.relayUrl}, ${input.relayToken?.provider ?? null}, ${input.relayToken?.reference ?? null},
        ${input.projectId}, ${Number(input.autoReadOnlyReply)}, ${Number(input.replyInThread)},
        ${Number(input.notifyOnNeedsYou)}
      )
      ON CONFLICT (singleton) DO UPDATE SET
        relay_url = excluded.relay_url, relay_token_provider = excluded.relay_token_provider,
        relay_token_reference = excluded.relay_token_reference, project_id = excluded.project_id,
        auto_read_only_reply = excluded.auto_read_only_reply, reply_in_thread = excluded.reply_in_thread,
        notify_on_needs_you = excluded.notify_on_needs_you
    `;
  });

  const get = Effect.fn("FeishuStore.get")(function* (id: string) {
    const [row] = yield* sql`SELECT ${columns} FROM pipeline_feishu_tickets WHERE id = ${id}`;
    return row ? yield* decodeTicket(row) : null;
  });

  const list = Effect.fn("FeishuStore.list")(function* () {
    const rows = yield* sql`
      SELECT ${columns} FROM pipeline_feishu_tickets ORDER BY updated_at DESC, id LIMIT 100
    `;
    return yield* Effect.forEach(rows, (row) => decodeTicket(row));
  });

  const intake = Effect.fn("FeishuStore.intake")(function* (
    item: FeishuInbound,
    projectId: ProjectId,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql`
      INSERT INTO pipeline_feishu_tickets (
        id, message_id, chat_id, chat_type, sender_id, sender_name, text, attachments_json,
        status, project_id, created_at, updated_at
      ) VALUES (
        ${item.id}, ${item.messageId}, ${item.chatId}, ${item.chatType}, ${item.senderId}, ${item.senderName},
        ${item.text}, ${encodeAttachments(item.attachments)}, 'pending', ${projectId}, ${item.createdAt}, ${now}
      )
      ON CONFLICT (message_id) DO UPDATE SET attachments_json = excluded.attachments_json
      RETURNING ${columns}
    `;
    return yield* decodeTicket(row);
  });

  const answer = Effect.fn("FeishuStore.answer")(function* (id: string, replyText: string) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE pipeline_feishu_tickets SET
        status = CASE WHEN status = 'converted' THEN status ELSE 'answered' END,
        reply_text = ${replyText}, updated_at = ${now}
      WHERE id = ${id}
    `;
  });

  const convert = Effect.fn("FeishuStore.convert")(function* (id: string, threadId: ThreadId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE pipeline_feishu_tickets SET status = 'converted', spawned_thread_id = ${threadId},
        updated_at = ${now} WHERE id = ${id}
    `;
  });

  return { answer, config, convert, get, intake, list, setConfig };
});
