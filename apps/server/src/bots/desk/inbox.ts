import {
  AlreadyDecidedError,
  MessageSource,
  ReasonRequiredError,
  TopicMessage,
  type DecideInboxInput,
  type DeskPage,
  type InboxItem,
  type InboxSource,
  type InboxState,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { BotDatabase } from "../BotDatabase.ts";
import { TopicBus } from "../contract/services.ts";

const inbox = "refresh.inbox";
const decodeMessage = Schema.decodeUnknownSync(TopicMessage);
const decodeSource = Schema.decodeSync(Schema.fromJsonString(MessageSource));

export class CanReadInboxSourceThread extends Context.Reference<boolean>(
  "t3/bots/CanReadInboxSourceThread",
  { defaultValue: () => true },
) {}

interface MessageRow {
  readonly id: string;
  readonly seq: number;
  readonly topic: string;
  readonly source_json: string;
  readonly dedupe_key: string;
  readonly payload_json: string;
  readonly created_at: string;
}

type DecisionRow =
  | { readonly kind: "adopted"; readonly at: string; readonly reason: null }
  | { readonly kind: "rejected"; readonly at: string; readonly reason: string }
  | { readonly kind: null; readonly at: null; readonly reason: null };

const toMessage = (row: MessageRow) =>
  decodeMessage({
    id: row.id,
    seq: row.seq,
    topic: row.topic,
    source: decodeSource(row.source_json),
    dedupeKey: row.dedupe_key,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
  });

export const listInbox = Effect.fn("BuiltInDesk.listInbox")(function* (
  state: InboxState,
  page: DeskPage,
) {
  const sql = yield* BotDatabase;
  const rows = yield* sql<MessageRow & DecisionRow>`
      SELECT m.*, d.kind, d.at, d.reason
      FROM topic_messages AS m LEFT JOIN desk_decisions AS d ON d.message_id = m.id
      WHERE m.topic = ${inbox} AND (d.kind IS NULL) = ${state === "pending" ? 1 : 0}
        AND m.seq < ${page.beforeSeq ?? Number.MAX_SAFE_INTEGER}
      ORDER BY m.seq DESC LIMIT ${page.limit}
    `.pipe(Effect.orDie);
  return rows.map((row): InboxItem => ({
    message: toMessage(row),
    decision:
      row.kind === null
        ? null
        : row.kind === "rejected"
          ? { kind: row.kind, reason: row.reason, at: row.at }
          : { kind: row.kind, at: row.at },
  }));
});

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const bus = yield* TopicBus;
  const threads = yield* ThreadManagementService;
  const decisions = yield* PubSub.sliding<void>(1);

  const decide = Effect.fn("BuiltInDesk.decide")(function* (
    messageId: string,
    input: DecideInboxInput,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<MessageRow & { kind: string | null }>`
          SELECT m.*, d.kind FROM topic_messages AS m
          LEFT JOIN desk_decisions AS d ON d.message_id = m.id
          WHERE m.id = ${messageId} AND m.topic = ${inbox}
        `;
          if (row === undefined)
            return yield* Effect.die(new Error("Inbox message was not found."));
          if (row.kind !== null) return yield* new AlreadyDecidedError({ messageId });
          const reason = input.kind === "rejected" ? input.reason.trim() : null;
          if (reason === "") return yield* new ReasonRequiredError({ messageId });

          const at = DateTime.formatIso(yield* DateTime.now);
          const decision =
            reason === null
              ? ({ kind: "adopted", at } as const)
              : ({ kind: "rejected", at, reason } as const);
          yield* sql`
          INSERT INTO desk_decisions (message_id, kind, at, reason)
          VALUES (${messageId}, ${decision.kind}, ${at}, ${reason})
        `;
          const item = { message: toMessage(row), decision };
          yield* bus.notifyInboxDecided(item);
          yield* sql.afterCommit(PubSub.publish(decisions, undefined).pipe(Effect.asVoid));
          return item;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const countPending = Effect.fn("BuiltInDesk.countPending")(function* () {
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM topic_messages AS m
      LEFT JOIN desk_decisions AS d ON d.message_id = m.id
      WHERE m.topic = ${inbox} AND d.message_id IS NULL
    `.pipe(Effect.orDie);
    return row!.count;
  });

  const pendingInboxCount = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(decisions);
        return Stream.merge(
          Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)),
          bus.subscribe(inbox).pipe(Stream.as(undefined)),
        ).pipe(Stream.mapEffect(countPending), Stream.changes);
      }),
    );

  const sourceOf = Effect.fn("BuiltInDesk.sourceOf")(function* (
    messageId: string,
  ): Effect.fn.Return<InboxSource> {
    if (!(yield* CanReadInboxSourceThread)) return { kind: "forbidden" };
    const [row] = yield* sql<{ readonly source_json: string }>`
      SELECT source_json FROM topic_messages WHERE id = ${messageId} AND topic = ${inbox}
    `.pipe(Effect.orDie);
    if (row === undefined) return { kind: "none" };
    const source = decodeSource(row.source_json);
    if (source.kind !== "thread" && source.kind !== "bot_run") return { kind: "none" };

    let threadId = source.kind === "thread" ? source.threadId : null;
    if (source.kind === "bot_run") {
      const [run] = yield* sql<{ readonly thread_id: ThreadId | null }>`
        SELECT thread_id FROM bot_runs WHERE id = ${source.botRunId}
      `.pipe(Effect.orDie);
      threadId = run?.thread_id ?? null;
    }
    if (threadId === null) return { kind: "none" };
    const titles = yield* threads.getThreadTitles([threadId]).pipe(Effect.orDie);
    return Object.hasOwn(titles, threadId) ? { kind: "thread", threadId } : { kind: "deleted" };
  });

  return {
    listInbox: (state: InboxState, page: DeskPage) =>
      listInbox(state, page).pipe(Effect.provideService(BotDatabase, sql)),
    decide,
    pendingInboxCount,
    sourceOf,
  };
});
