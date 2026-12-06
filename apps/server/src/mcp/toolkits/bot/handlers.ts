import {
  type Bot,
  isListedThreadLineage,
  OrchestratorMcpFailure,
  resolveBotProjectId,
  resolveSpeakingBot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as BotMemory from "../../../orchestration-v2/BotMemory.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { loadCaller, newCommandId, unavailable } from "../../threadAccess.ts";
import { BotToolkit } from "./tools.ts";

const readSettings = Effect.fn("BotToolkit.readSettings")(function* () {
  return yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(unavailable),
  );
});

const readBots = Effect.fn("BotToolkit.readBots")(function* () {
  return (yield* readSettings()).bots;
});

/** The bot speaking in the caller's chat; a group chat's notes are its lead's. */
const callerBot = Effect.fn("BotToolkit.callerBot")(function* () {
  const { caller } = yield* loadCaller();
  const speaking = resolveSpeakingBot(yield* readBots(), caller?.botId);
  if (speaking === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This thread is not a bot's chat, so it has no bot notes.",
    });
  }
  return speaking.speaker;
});

const readNotes = Effect.fn("BotToolkit.readNotes")(function* () {
  const bot = yield* callerBot();
  const memory = yield* BotMemory.BotMemoryService;
  const notes = yield* memory.read(bot.id).pipe(Effect.mapError(unavailable));
  return { bot: bot.name, notes };
});

const saveNotes = Effect.fn("BotToolkit.saveNotes")(function* ({
  notes,
}: {
  readonly notes?: string | undefined;
}) {
  const bot = yield* callerBot();
  const memory = yield* BotMemory.BotMemoryService;
  const saved = notes ?? "";
  yield* memory.save(bot.id, saved).pipe(Effect.mapError(unavailable));
  return { bot: bot.name, notes: saved };
});

const findBot = (bots: ReadonlyArray<Bot>, name: string) => {
  const wanted = name.trim().toLowerCase();
  const found = bots.find((bot) => bot.name.toLowerCase() === wanted);
  if (found !== undefined) return Effect.succeed(found);
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        bots.length === 0
          ? "This environment has no bots."
          : `No bot is named "${name}". Bots: ${bots.map((bot) => bot.name).join(", ")}.`,
    }),
  );
};

const messageBot = Effect.fn("BotToolkit.messageBot")(function* (
  input: { readonly bot: string; readonly message: string },
  modes: McpToolAccess.StartedModes,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { caller, threads } = yield* loadCaller();
  if (caller === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Only an agent in a thread can message a bot.",
    });
  }
  const { bots, botFolders } = yield* readSettings();
  const target = yield* findBot(bots, input.bot);
  if (target.id === caller.botId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `This is ${target.name}'s chat already.`,
    });
  }
  const chats = yield* threads
    .listProjectThreads({ includeSubagents: false })
    .pipe(Effect.mapError(unavailable));
  // A bot's current chat is its most recently active top-level thread.
  const chat = chats
    .filter((thread) => thread.botId === target.id && isListedThreadLineage(thread.lineage))
    .reduce<(typeof chats)[number] | undefined>(
      (latest, thread) =>
        latest === undefined || DateTime.isGreaterThan(thread.updatedAt, latest.updatedAt)
          ? thread
          : latest,
      undefined,
    );
  if (chat !== undefined) {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const sent = yield* service.sendToThread(scope, {
      threadId: chat.id,
      message: input.message,
      mode: "auto",
    });
    return { bot: target.name, threadId: sent.threadId };
  }
  const speaker = resolveSpeakingBot(bots, target.id)?.speaker ?? target;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const launched = yield* launcher
    .launch({
      commandId: yield* newCommandId(),
      projectId: resolveBotProjectId(botFolders, target) ?? caller.projectId,
      title: target.name,
      titleRenamed: true,
      modelSelection: speaker.modelSelection ?? caller.modelSelection,
      runtimeMode: modes.runtimeMode,
      interactionMode: modes.interactionMode,
      botId: target.id,
      workspaceStrategy: { type: "root" },
      initialMessage: { text: input.message, attachments: [], senderThreadId: caller.id },
      createdBy: "agent",
      creationSource: "mcp",
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Could not start ${target.name}'s chat: ${error.message}`,
          }),
      ),
    );
  return { bot: target.name, threadId: launched.threadId };
});

export const layer = McpToolAccess.toLayer(BotToolkit, {
  t3_bot_notes: McpToolAccess.either(
    ({ notes }) => notes === undefined,
    McpToolAccess.readsAsCaller(readNotes),
    McpToolAccess.actsAsCaller(saveNotes),
  ),
  t3_bot_message: McpToolAccess.startsThreads(() => ({}), messageBot, {
    refused: "message this environment's bots",
  }),
});
