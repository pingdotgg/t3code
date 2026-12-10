import {
  Bot,
  BotDeletedError,
  BotNotFoundError,
  BotThreadLink,
  CommandId,
  botConversationThreadId,
  type BotId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { BotDatabase } from "../BotDatabase.ts";

const decodeConversationBot = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Bot.fields.name,
    status: Bot.fields.status,
    conversation_thread_id: Bot.fields.conversationThreadId,
    model_selection_json: Schema.fromJsonString(Bot.fields.modelSelection),
    conversation_count: Schema.Number,
  }),
);
const decodeLink = Schema.decodeUnknownSync(BotThreadLink);

export const make = Effect.gen(function* () {
  const sql = yield* BotDatabase;
  const folders = yield* ManagedProjectFolders;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const changes = yield* PubSub.sliding<void>(1);

  const open = Effect.fn("BotConversations.open")(
    function* (botId: BotId) {
      const [row] = yield* sql`
        SELECT name, status, conversation_thread_id, model_selection_json,
          (SELECT COUNT(*) FROM bot_thread_links WHERE bot_id = bots.id
            AND relation = 'conversation') AS conversation_count
        FROM bots WHERE id = ${botId}
      `;
      if (row === undefined) return yield* new BotNotFoundError({ botId });
      const bot = decodeConversationBot(row);
      if (bot.status === "deleted") return yield* new BotDeletedError({ botId });

      const currentId = bot.conversation_thread_id;
      if (currentId !== null) {
        const thread = yield* threads.getThreadShell(currentId).pipe(Effect.orDie);
        if (thread?.deletedAt === null) return { threadId: currentId, created: false };
      }

      const { projectId } = yield* folders.ensureBotHomeProject(botId, bot.name).pipe(Effect.orDie);
      const threadId = botConversationThreadId(botId, bot.conversation_count + 1);
      // The native launch commits in a separate database. A retry can reclaim the same thread.
      const existing = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
      if (existing === null) {
        yield* launch
          .launch({
            commandId: CommandId.make(threadId),
            threadId,
            projectId,
            title: bot.name,
            titleRenamed: true,
            modelSelection: bot.model_selection_json,
            runtimeMode: "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(Effect.orDie);
      }

      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
        VALUES (${botId}, ${threadId}, 'conversation', ${at})
      `;
      yield* sql`UPDATE bots SET conversation_thread_id = ${threadId} WHERE id = ${botId}`;
      return { threadId, created: true };
    },
    (effect) =>
      sql.withTransaction(effect).pipe(
        Effect.catchTags({ SqlError: Effect.die }),
        Effect.tap(({ created }) => (created ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.uninterruptible,
      ),
  );

  const listForBot = Effect.fn("BotConversations.listForBot")(function* (botId: BotId) {
    const rows = yield* sql`
      SELECT l.bot_id AS "botId", l.thread_id AS "threadId", l.relation, l.at
      FROM bot_thread_links l JOIN bots b ON b.id = l.bot_id
      WHERE l.bot_id = ${botId} AND l.relation = 'conversation' AND l.thread_id = b.conversation_thread_id
    `.pipe(Effect.orDie);
    return rows.map((row) => decodeLink(row));
  });

  return { open, listForBot, changes: Stream.fromPubSub(changes) };
});
