import {
  Bot,
  BotDeletedError,
  BotHandoffThreadNotFoundError,
  BotId,
  BotNotFoundError,
  BotThreadAttribution,
  BotThreadLink,
  BotThreadNotLinkedError,
  BotThreadRunningError,
  CommandId,
  IsoDateTime,
  type BotThreadAction,
  type BotThreadAttributionInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as BotDatabase from "../BotDatabase.ts";

type BotIdentity = BotThreadAttribution & Pick<Bot, "status">;

interface LinkStore {
  readonly actor: (threadId: ThreadId) => Effect.Effect<BotId | null>;
  readonly linked: (botId: BotId, threadId: ThreadId) => Effect.Effect<boolean>;
  readonly bot: (botId: BotId) => Effect.Effect<BotIdentity | null>;
  readonly insert: (link: BotThreadLink) => Effect.Effect<BotThreadLink>;
}

const settlementPrefix = "mcp:bot-settle:";
const decodeSettlement = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([BotId, CommandId])),
);

// Keep attribution with the native settle event so it follows the same commit and replay.
export const settlementCommandId = (botId: BotId, commandId: CommandId): CommandId =>
  CommandId.make(settlementPrefix + JSON.stringify([botId, commandId]));

const settlingBot = (commandId: CommandId | null) =>
  commandId?.startsWith(settlementPrefix)
    ? (Option.getOrNull(decodeSettlement(commandId.slice(settlementPrefix.length)))?.[0] ?? null)
    : null;

const makeGuard = Effect.fn("BotThreadGuard.make")(function* (store: LinkStore) {
  const threads = yield* ThreadManagement.ThreadManagementService;

  const record = Effect.fn("BotThreadGuard.record")(function* (
    botId: BotId,
    threadId: ThreadId,
    relation: "launched" | "handed_to",
  ) {
    const at = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    return yield* store.insert({ botId, threadId, relation, at });
  });

  const check = Effect.fn("BotThreadGuard.check")(function* (
    botId: BotId,
    threadId: ThreadId,
    action: BotThreadAction,
  ) {
    if (!(yield* store.linked(botId, threadId))) {
      return yield* new BotThreadNotLinkedError({ botId, threadId });
    }
    if (action === "end") {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
      if (shell?.activeRunId != null) return yield* new BotThreadRunningError({ botId, threadId });
    }
  });

  const handTo = Effect.fn("BotThreadGuard.handTo")(function* (
    botId: BotId,
    threadId: ThreadId,
    _by: { kind: "user" },
  ) {
    const bot = yield* store.bot(botId);
    if (bot === null) return yield* new BotNotFoundError({ botId });
    if (bot.status === "deleted") return yield* new BotDeletedError({ botId });
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
    if (shell === null || shell.deletedAt !== null) {
      return yield* new BotHandoffThreadNotFoundError({ threadId });
    }
    return yield* record(botId, threadId, "handed_to");
  });

  const attribution = Effect.fn("BotThreadGuard.attribution")(function* (
    input: BotThreadAttributionInput,
  ) {
    const botId =
      input.kind === "sender"
        ? yield* store.actor(input.threadId)
        : yield* threads
            .streamStoredEventsFrom({
              threadId: input.threadId,
              eventType: "thread.settled",
              throughSequence: yield* threads
                .getThreadEventSequence(input.threadId)
                .pipe(Effect.orDie),
            })
            .pipe(
              Stream.runFold(
                (): BotId | null => null,
                (botId, { commandId, event }) => {
                  if (
                    event.type !== "thread.settled" ||
                    event.payload.settledAt === null ||
                    DateTime.formatIso(event.payload.settledAt) !== input.settledAt
                  ) {
                    return botId;
                  }
                  return settlingBot(commandId);
                },
              ),
              Effect.orDie,
            );
    const bot = botId === null ? null : yield* store.bot(botId);
    return bot === null ? null : { id: bot.id, name: bot.name, avatar: bot.avatar };
  });

  return {
    actingBot: store.actor,
    check,
    recordLaunched: (botId: BotId, threadId: ThreadId) => record(botId, threadId, "launched"),
    handTo,
    attribution,
  };
});

const decodeLink = Schema.decodeUnknownSync(BotThreadLink);
const decodeBot = Schema.decodeUnknownSync(
  Schema.Struct({
    id: BotId,
    name: Bot.fields.name,
    avatar: Schema.fromJsonString(Bot.fields.avatar),
    status: Bot.fields.status,
  }),
);

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;

  const actor = Effect.fn("BotThreadGuard.actor")(function* (threadId: ThreadId) {
    // Runs already own their thread id in bot_runs, including runs created before the guard.
    const [row] = yield* sql<{ botId: string }>`
      SELECT bot_id AS "botId" FROM bot_thread_links
      WHERE thread_id = ${threadId} AND relation IN ('conversation', 'run')
      UNION ALL
      SELECT bot_id AS "botId" FROM bot_runs WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.orDie);
    return row === undefined ? null : BotId.make(row.botId);
  });

  const linked = Effect.fn("BotThreadGuard.linked")(function* (botId: BotId, threadId: ThreadId) {
    const [row] = yield* sql`
      SELECT 1 FROM bot_thread_links WHERE bot_id = ${botId} AND thread_id = ${threadId}
      UNION ALL
      SELECT 1 FROM bot_runs WHERE bot_id = ${botId} AND thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.orDie);
    return row !== undefined;
  });

  const bot = Effect.fn("BotThreadGuard.bot")(function* (botId: BotId) {
    const [row] = yield* sql`
      SELECT id, name, avatar_json AS avatar, status FROM bots WHERE id = ${botId}
    `.pipe(Effect.orDie);
    return row === undefined ? null : decodeBot(row);
  });

  const insert = Effect.fn("BotThreadGuard.insert")(function* (link: BotThreadLink) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
          INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
          SELECT ${link.botId}, ${link.threadId}, ${link.relation}, ${link.at}
          WHERE NOT EXISTS (
            SELECT 1 FROM bot_runs WHERE bot_id = ${link.botId} AND thread_id = ${link.threadId}
          )
          ON CONFLICT (bot_id, thread_id) DO NOTHING
        `;
          const [row] = yield* sql`
          SELECT bot_id AS "botId", thread_id AS "threadId", relation, at
          FROM bot_thread_links WHERE bot_id = ${link.botId} AND thread_id = ${link.threadId}
          UNION ALL
          SELECT bot_id AS "botId", thread_id AS "threadId", 'run' AS relation, started_at AS at
          FROM bot_runs WHERE bot_id = ${link.botId} AND thread_id = ${link.threadId}
          LIMIT 1
        `;
          return decodeLink(row);
        }),
      )
      .pipe(Effect.orDie);
  });

  return yield* makeGuard({ actor, linked, bot, insert });
});

export const makeMemory = Effect.fn("BotThreadGuard.makeMemory")(function* (seed: {
  readonly bots: readonly BotIdentity[];
  readonly links: readonly BotThreadLink[];
}) {
  const byThread = new Map<ThreadId, Map<BotId, BotThreadLink>>();
  for (const link of seed.links) {
    const links = byThread.get(link.threadId) ?? new Map();
    links.set(link.botId, link);
    byThread.set(link.threadId, links);
  }
  return yield* makeGuard({
    actor: (threadId) =>
      Effect.sync(
        () =>
          [...(byThread.get(threadId)?.values() ?? [])].find(
            ({ relation }) => relation === "conversation" || relation === "run",
          )?.botId ?? null,
      ),
    linked: (botId, threadId) => Effect.sync(() => byThread.get(threadId)?.has(botId) ?? false),
    bot: (botId) => Effect.succeed(seed.bots.find(({ id }) => id === botId) ?? null),
    insert: (link) =>
      Effect.sync(() => {
        const links = byThread.get(link.threadId) ?? new Map();
        const existing = links.get(link.botId);
        if (existing !== undefined) return existing;
        links.set(link.botId, link);
        byThread.set(link.threadId, links);
        return link;
      }),
  });
});
