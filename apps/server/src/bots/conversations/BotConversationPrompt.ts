import { Bot, BotDeletedError, isBotConversationThread, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { botHomeDirectory } from "../../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as Templates from "../templates/TemplateLoader.ts";

const decodeBot = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Bot.fields.id,
    status: Bot.fields.status,
    source_json: Schema.fromJsonString(Bot.fields.source),
    manual_prompt: Schema.NullOr(Schema.String),
  }),
);

const make = Effect.gen(function* () {
  const sql = yield* BotDatabase.BotDatabase;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const templates = yield* Templates.make;

  return Effect.fn("BotConversationPrompt.forRun")(function* (threadId: ThreadId, ordinal: number) {
    if (!isBotConversationThread(threadId)) return undefined;
    const [row] = yield* sql`
      SELECT b.id, b.status, b.source_json, b.manual_prompt
      FROM bot_thread_links l JOIN bots b ON b.id = l.bot_id
      WHERE l.thread_id = ${threadId} AND l.relation = 'conversation'
    `.pipe(Effect.orDie);
    if (row === undefined) return undefined;
    const bot = decodeBot(row);
    if (bot.status === "deleted") return yield* new BotDeletedError({ botId: bot.id });
    if (ordinal !== 1) return undefined;

    const template =
      bot.source_json.kind === "template"
        ? yield* templates.load(bot.source_json.templateId)
        : undefined;
    const memory = path.join(botHomeDirectory(baseDir, bot.id, path), "MEMORY.md");
    return [
      template?.soul,
      template?.prompt ?? bot.manual_prompt,
      `Read and maintain your memory in ${memory} and its sibling memory/ directory.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  });
});

export class BotConversationPrompt extends Context.Service<
  BotConversationPrompt,
  Effect.Success<typeof make>
>()("t3/bots/conversations/BotConversationPrompt") {}

export const layer = Layer.effect(BotConversationPrompt, make).pipe(
  Layer.provide(Layer.mergeAll(BotDatabase.layer, ProcessRunner.layer)),
);
