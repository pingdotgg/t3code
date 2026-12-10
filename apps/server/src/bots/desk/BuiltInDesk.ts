import {
  ActivityPayload,
  AlreadyUndoneError,
  MessageSource,
  NotUndoableError,
  type ActivityItem,
  type ActivitySummary,
  type DeskFilter,
  type DeskPage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { BotDatabase } from "../BotDatabase.ts";
import { toMessage, type MessageRow } from "../bus/TopicBus.ts";
import { TopicBus, type BuiltInDesk } from "../contract/services.ts";

const activity = "refresh.activity";
const decodePayload = Schema.decodeUnknownSync(ActivityPayload);
const decodeSource = Schema.decodeSync(Schema.fromJsonString(MessageSource));

function undoneAt(at: string | null) {
  return at === null ? null : { at, by: "user" as const };
}

interface ActivityRow extends MessageRow {
  readonly undone_at: string | null;
}

const toItem = (row: ActivityRow): ActivityItem => ({
  message: toMessage(row),
  undone: undoneAt(row.undone_at),
});

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const bus = yield* TopicBus;

  const activityRows = (filter: DeskFilter, page: DeskPage) => sql`
    FROM topic_messages m
    LEFT JOIN desk_decisions d ON d.message_id = m.id AND d.kind = 'undone'
    WHERE m.topic = ${activity}
      ${filter.topic === undefined ? sql`` : sql`AND m.topic = ${filter.topic}`}
      ${filter.botId === undefined ? sql`` : sql`AND json_extract(m.source_json, '$.botId') = ${filter.botId}`}
      ${filter.sourceKind === undefined ? sql`` : sql`AND json_extract(m.source_json, '$.kind') = ${filter.sourceKind}`}
      ${filter.since === undefined ? sql`` : sql`AND julianday(m.created_at) >= julianday(${filter.since})`}
      ${page.beforeSeq === undefined ? sql`` : sql`AND m.seq < ${page.beforeSeq}`}
    ORDER BY m.seq DESC LIMIT ${page.limit}
  `;

  const listActivity = Effect.fn("BuiltInDesk.listActivity")(function* (
    filter: DeskFilter,
    page: DeskPage,
  ) {
    const rows = yield* sql<ActivityRow>`
      SELECT m.*, d.at AS undone_at ${activityRows(filter, page)}
    `.pipe(Effect.orDie);
    return rows.map(toItem);
  });

  const listActivitySummaries = Effect.fn("BuiltInDesk.listActivitySummaries")(function* (
    filter: DeskFilter,
    page: DeskPage,
  ) {
    const rows = yield* sql<{
      readonly id: string;
      readonly seq: number;
      readonly topic: string;
      readonly source_json: string;
      readonly created_at: string;
      readonly summary: string;
      readonly undoable: number;
      readonly undone_at: string | null;
    }>`
      SELECT m.id, m.seq, m.topic, m.source_json, m.created_at, d.at AS undone_at,
        json_extract(m.payload_json, '$.summary') AS summary,
        json_type(m.payload_json, '$.undo') = 'object' AS undoable
      ${activityRows(filter, page)}
    `.pipe(Effect.orDie);
    return rows.map((row): ActivitySummary => ({
      id: row.id,
      seq: row.seq,
      topic: row.topic,
      source: decodeSource(row.source_json),
      createdAt: row.created_at,
      summary: row.summary,
      undoable: row.undoable === 1,
      undone: undoneAt(row.undone_at),
    }));
  });

  const getActivity = Effect.fn("BuiltInDesk.getActivity")(function* (messageId: string) {
    const [row] = yield* sql<ActivityRow>`
      SELECT m.*, d.at AS undone_at FROM topic_messages m
      LEFT JOIN desk_decisions d ON d.message_id = m.id AND d.kind = 'undone'
      WHERE m.topic = ${activity} AND m.id = ${messageId}
    `.pipe(Effect.orDie);
    return row === undefined ? null : toItem(row);
  });

  const undo = Effect.fn("BuiltInDesk.undo")(function* (messageId: string) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getActivity(messageId);
          if (item === null || decodePayload(item.message.payload).undo === undefined) {
            return yield* new NotUndoableError({ messageId });
          }
          const at = yield* DateTime.nowAsDate.pipe(Effect.map((time) => time.toISOString()));
          const [decision] = yield* sql`
          INSERT INTO desk_decisions (message_id, kind, at) VALUES (${messageId}, 'undone', ${at})
          ON CONFLICT (message_id) DO NOTHING RETURNING message_id
        `;
          if (decision === undefined) return yield* new AlreadyUndoneError({ messageId });

          const undone = { at, by: "user" as const };
          yield* bus
            .emit(
              { kind: "host" },
              {
                topic: "refresh.activity.undone",
                dedupeKey: messageId,
                payload: { message: item.message, undone },
              },
            )
            .pipe(Effect.orDie);
          return { message: item.message, undone };
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  return {
    listActivity,
    listActivitySummaries,
    getActivity,
    undo,
    activityRevision: bus.activityRevision,
  };
});

export const layer = (
  tag: typeof BuiltInDesk,
  inbox: Pick<BuiltInDesk["Service"], "listInbox" | "decide" | "pendingInboxCount" | "sourceOf">,
) =>
  Layer.effect(
    tag,
    Effect.map(make, (activity) => ({ ...activity, ...inbox })),
  );
