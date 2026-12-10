// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 fingerprints canonical JSON at the persistence boundary.
import * as NodeCrypto from "node:crypto";

import {
  ActivityPayload,
  BotRunEndedError,
  BotRunNotFoundError,
  InboxPayload,
  MessageSource,
  PayloadInvalidError,
  TopicNotAllowedError,
  type ActivityUndoneNotification,
  type BotId,
  type BotRunId,
  type EmitInput,
  type InboxDecidedNotification,
  type ThreadId,
  type TopicPage,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { BotDatabase } from "../BotDatabase.ts";

const topicName = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/;
export const isTopicName = (topic: string) => topicName.test(topic);
const payloadLimit = 64 * 1024;
const isJson = Schema.is(Schema.Json);
const isActivity = Schema.is(ActivityPayload);
const isInbox = Schema.is(InboxPayload);
const isPayloadError = Schema.is(PayloadInvalidError);
const sourceCodec = Schema.fromJsonString(MessageSource);
const encodeSource = Schema.encodeSync(sourceCodec);
const decodeSource = Schema.decodeSync(sourceCodec);
const decodeAllowedTopics = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodePayload = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

export interface MessageRow {
  readonly seq: number;
  readonly id: string;
  readonly topic: string;
  readonly source_json: string;
  readonly dedupe_key: string;
  readonly payload_json: string;
  readonly created_at: string;
}

export const toMessage = (row: MessageRow) => ({
  id: row.id,
  seq: row.seq,
  topic: row.topic,
  source: decodeSource(row.source_json),
  dedupeKey: row.dedupe_key,
  payload: decodePayload(row.payload_json),
  createdAt: row.created_at,
});

const sourceKey = (source: MessageSource) => {
  switch (source.kind) {
    case "bot_run":
      return `bot_run:${source.botRunId}`;
    case "thread":
      return `thread:${source.threadId}`;
    case "plugin":
      return `plugin:${source.pluginId}`;
    case "host":
    case "user":
      return source.kind;
  }
};

export const readBySource = Effect.fn("TopicBus.readBySource")(function* (
  topic: string,
  source: MessageSource,
  limit: number,
  dedupeKey?: string,
) {
  const sql = yield* BotDatabase;
  const rows = yield* sql<MessageRow>`
    SELECT * FROM topic_messages WHERE source_key = ${sourceKey(source)} AND topic = ${topic}
      ${dedupeKey === undefined ? sql`` : sql`AND dedupe_key = ${dedupeKey}`}
    ORDER BY seq LIMIT ${limit}
  `.pipe(Effect.orDie);
  return rows.map(toMessage);
});

const encodePayload = (topic: string, payload: unknown) => {
  if (!isJson(payload)) {
    throw new PayloadInvalidError({ message: "The topic payload must be JSON." });
  }
  if (
    (topic === "refresh.activity" && !isActivity(payload)) ||
    (topic === "refresh.inbox" && !isInbox(payload))
  ) {
    throw new PayloadInvalidError({ message: `Invalid payload for ${topic}.` });
  }
  const json = stableStringify(payload);
  if (Buffer.byteLength(json, "utf8") > payloadLimit) {
    throw new PayloadInvalidError({ message: "The topic payload exceeds 64 KB." });
  }
  return json;
};

interface RunIdentity {
  readonly id: BotRunId;
  readonly bot_id: BotId;
}

export const resolveEmitSource = Effect.fn("TopicBus.resolveEmitSource")(function* (input: {
  readonly runId?: BotRunId;
  readonly threadId?: ThreadId;
  readonly callerThreadId?: ThreadId;
}): Effect.fn.Return<MessageSource, BotRunNotFoundError, BotDatabase> {
  const sql = yield* BotDatabase;
  const threadId = input.callerThreadId ?? input.threadId;
  if (input.runId !== undefined) {
    const [run] = yield* sql<RunIdentity>`
      SELECT id, bot_id FROM bot_runs WHERE id = ${input.runId}
        AND (${input.callerThreadId ?? null} IS NULL OR thread_id = ${input.callerThreadId ?? null})
    `.pipe(Effect.orDie);
    if (run === undefined) {
      return yield* new BotRunNotFoundError({ botRunId: input.runId });
    }
    return { kind: "bot_run", botRunId: run.id, botId: run.bot_id };
  }
  if (threadId === undefined) return { kind: "user" };

  const [run] = yield* sql<RunIdentity>`
    SELECT id, bot_id FROM bot_runs WHERE thread_id = ${threadId}
  `.pipe(Effect.orDie);
  return run === undefined
    ? { kind: "thread", threadId }
    : { kind: "bot_run", botRunId: run.id, botId: run.bot_id };
});

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  // The stream reads committed rows by cursor, so one wake-up can cover several commits.
  const committed = yield* PubSub.sliding<void>(1);

  const persistMessage = Effect.fn("TopicBus.persistMessage")(function* (
    source: MessageSource,
    topic: string,
    payload: string,
    dedupeKey: string,
  ) {
    const key = sourceKey(source);
    const persist = Effect.gen(function* () {
      if (source.kind === "bot_run") {
        const [bot] = yield* sql<{
          readonly allowed_topics_json: string;
          readonly run_status: string | null;
        }>`
          SELECT allowed_topics_json,
            (SELECT status FROM bot_runs WHERE id = ${source.botRunId}) AS run_status
          FROM bots WHERE id = ${source.botId}
        `;
        if (bot !== undefined && bot.run_status !== null && bot.run_status !== "running") {
          return yield* new BotRunEndedError({ botRunId: source.botRunId });
        }
        if (bot === undefined || !decodeAllowedTopics(bot.allowed_topics_json).includes(topic)) {
          return yield* new TopicNotAllowedError({ topic });
        }
      }
      const createdAt = yield* DateTime.nowAsDate.pipe(Effect.map((now) => now.toISOString()));
      const [inserted] = yield* sql<MessageRow>`
        INSERT INTO topic_messages (id, topic, source_key, source_json, dedupe_key, payload_json, created_at)
        VALUES (${NodeCrypto.randomUUID()}, ${topic}, ${key}, ${encodeSource(source)}, ${dedupeKey}, ${payload}, ${createdAt})
        ON CONFLICT (source_key, topic, dedupe_key) DO NOTHING
        RETURNING *
      `;
      if (inserted === undefined) {
        const [existing] = yield* sql<MessageRow>`
          SELECT * FROM topic_messages
          WHERE source_key = ${key} AND topic = ${topic} AND dedupe_key = ${dedupeKey}
        `;
        if (existing === undefined) {
          return yield* Effect.die(
            new Error("Topic deduplication did not find the existing message."),
          );
        }
        return { message: toMessage(existing), duplicate: true };
      }
      if (source.kind === "bot_run") {
        yield* sql`
          UPDATE bot_runs SET output_count = output_count + 1 WHERE id = ${source.botRunId}
        `;
      }
      yield* sql.afterCommit(PubSub.publish(committed, undefined).pipe(Effect.asVoid));
      return { message: toMessage(inserted), duplicate: false };
    });
    return yield* sql.withTransaction(persist).pipe(Effect.catchTags({ SqlError: Effect.die }));
  });

  const emit = Effect.fn("TopicBus.emit")(function* (source: MessageSource, input: EmitInput) {
    const { topic } = input;
    if (
      !isTopicName(topic) ||
      (source.kind !== "host" &&
        topic.startsWith("refresh.") &&
        topic !== "refresh.activity" &&
        topic !== "refresh.inbox")
    ) {
      return yield* new TopicNotAllowedError({ topic });
    }

    const payload = yield* Effect.try({
      try: () => encodePayload(topic, input.payload),
      catch: (error) =>
        isPayloadError(error)
          ? error
          : new PayloadInvalidError({ message: "The topic payload must be JSON." }),
    });
    const dedupeKey =
      input.dedupeKey ?? NodeCrypto.createHash("sha256").update(payload).digest("hex");
    return yield* persistMessage(source, topic, payload, dedupeKey);
  });

  // Desk notifications include the full accepted message and can exceed the emit limit.
  const notifyDesk = (
    topic: "refresh.activity.undone" | "refresh.inbox.decided",
    item: ActivityUndoneNotification | InboxDecidedNotification,
  ) =>
    persistMessage({ kind: "host" }, topic, stableStringify(item), item.message.id).pipe(
      Effect.orDie,
      Effect.asVoid,
    );

  const notifyActivityUndone = Effect.fn("TopicBus.notifyActivityUndone")(
    (item: ActivityUndoneNotification) => notifyDesk("refresh.activity.undone", item),
  );

  const notifyInboxDecided = Effect.fn("TopicBus.notifyInboxDecided")(
    (item: InboxDecidedNotification) => notifyDesk("refresh.inbox.decided", item),
  );

  const read = Effect.fn("TopicBus.read")(function* (topic: string, page: TopicPage) {
    const rows = yield* sql<MessageRow>`
      SELECT * FROM topic_messages
      WHERE topic = ${topic} AND seq > ${page.afterSeq ?? 0}
      ORDER BY seq LIMIT ${page.limit}
    `.pipe(Effect.orDie);
    return rows.map(toMessage);
  });

  const subscribe = (topic: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(committed);
        // Attach before recording the cursor so commits after the snapshot cannot be missed.
        const [watermark] = yield* sql<{ readonly seq: number }>`
          SELECT COALESCE(MAX(seq), 0) AS seq FROM topic_messages WHERE topic = ${topic}
        `.pipe(Effect.orDie);
        let afterSeq = watermark?.seq ?? 0;
        const limit = 128;
        return Stream.fromSubscription(subscription).pipe(
          Stream.flatMap(() =>
            Stream.paginate(afterSeq, (cursor) =>
              read(topic, { afterSeq: cursor, limit }).pipe(
                Effect.map((batch) => {
                  afterSeq = batch.at(-1)?.seq ?? cursor;
                  return [
                    batch,
                    batch.length === limit ? Option.some(afterSeq) : Option.none(),
                  ] as const;
                }),
              ),
            ),
          ),
        );
      }),
    );

  const activityRevision = () =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(committed), (subscription) =>
        Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)).pipe(
          Stream.mapEffect(() =>
            sql<{ readonly seq: number }>`
              SELECT MAX(
                COALESCE((SELECT MAX(seq) FROM topic_messages WHERE topic = 'refresh.activity'), 0),
                COALESCE((SELECT MAX(seq) FROM topic_messages WHERE topic = 'refresh.activity.undone'), 0)
              ) AS seq
            `.pipe(
              Effect.orDie,
              Effect.map(([row]) => row!.seq),
            ),
          ),
          Stream.changes,
        ),
      ),
    );

  return { emit, read, subscribe, activityRevision, notifyActivityUndone, notifyInboxDecided };
});
