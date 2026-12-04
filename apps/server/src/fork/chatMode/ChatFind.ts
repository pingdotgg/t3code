import {
  isChatReplyTurnItemId,
  isSilentTriggerMessageId,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { JAVASCRIPT_TRIM_WHITESPACE } from "../../orchestration-v2/deferredCommandMessage.ts";
import { ProjectionStoreReadError } from "../../orchestration-v2/ProjectionStore.ts";
import { isChatVisibleTurnItem } from "./ChatFilter.ts";
import { chatFindTurnItemSql, isChatThreadSql } from "./ChatHistory.ts";

const CHAT_FIND_BATCH_SIZE = 128;

const encodeSources = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
);

export const isChatThread = Effect.fn("ChatFind.isChatThread")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ readonly is_chat: number }>`
    SELECT CASE WHEN ${isChatThreadSql(sql, threadId)} THEN 1 ELSE 0 END AS is_chat
  `;
  return row?.is_chat === 1;
});

export function isCandidate(
  row: {
    readonly sourceItemId: TurnItemId;
    readonly item: { readonly type: OrchestrationV2TurnItem["type"] };
  },
  isChat: boolean,
): boolean {
  if (isChat) {
    return (
      row.item.type === "user_message" ||
      (row.item.type === "assistant_message" && isChatReplyTurnItemId(row.sourceItemId)) ||
      row.item.type === "user_input_request"
    );
  }
  return ["user_message", "assistant_message", "proposed_plan", "user_input_request"].includes(
    row.item.type,
  );
}

export function shouldEmitSegments(item: OrchestrationV2TurnItem, isChat: boolean): boolean {
  if (item.type === "user_message" && isSilentTriggerMessageId(item.messageId)) return false;
  return !isChat || isChatVisibleTurnItem(item, { forLive: false });
}

interface FindSourceRow {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}

const loadBatch = Effect.fn("ChatFind.loadBatch")(
  function* <Row extends FindSourceRow>(
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    rows: readonly Row[],
  ) {
    if (rows.length === 0) return [];
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    );
    const payloads = yield* sql<{
      readonly thread_id: string;
      readonly turn_item_id: string;
      readonly payload_json: string;
      readonly entry_id: string;
      readonly run_id: OrchestrationV2TurnItem["runId"];
      readonly item_type: OrchestrationV2TurnItem["type"];
      readonly empty_text: number | null;
    }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.runId') AS run_id,
        json_extract(item.payload_json, '$.type') AS item_type,
        trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) = '' AS empty_text
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
      WHERE ${chatFindTurnItemSql(sql, "item")}
    `;

    const byThread = new Map<string, Map<string, (typeof payloads)[number]>>();
    for (const row of payloads) {
      let items = byThread.get(row.thread_id);
      if (!items) byThread.set(row.thread_id, (items = new Map()));
      items.set(row.turn_item_id, row);
    }

    return rows.flatMap((row) => {
      const payload = byThread.get(row.sourceThreadId)?.get(row.sourceItemId);
      return payload === undefined
        ? []
        : [
            {
              ...row,
              payload: payload.payload_json,
              entryId: payload.entry_id,
              runId: payload.run_id,
              type: payload.item_type,
              emptyText: payload.empty_text === 1,
            },
          ];
    });
  },
  (effect, _sql, threadId) =>
    effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
);

export const loadPayloads = Effect.fn("ChatFind.loadPayloads")(function* <
  Row extends FindSourceRow,
>(sql: SqlClient.SqlClient, threadId: ThreadId, rows: readonly Row[]) {
  const loaded: Array<
    Row & {
      readonly payload: string;
      readonly entryId: string;
      readonly runId: OrchestrationV2TurnItem["runId"];
      readonly type: OrchestrationV2TurnItem["type"];
      readonly emptyText: boolean;
    }
  > = [];
  for (let start = 0; start < rows.length; start += CHAT_FIND_BATCH_SIZE) {
    loaded.push(
      ...(yield* loadBatch(sql, threadId, rows.slice(start, start + CHAT_FIND_BATCH_SIZE))),
    );
  }
  return loaded;
});
