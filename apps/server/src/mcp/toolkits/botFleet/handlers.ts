import {
  BOT_T3_CHANNEL,
  type BotAsker,
  type BotError,
  BOT_FULL_ACCESS_GLOB,
  DEFAULT_BOT_ALLOW_GLOBS,
} from "@t3tools/contracts/bots";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as BotSafety from "../../../bots/BotSafety.ts";
import * as BotSecretRequests from "../../../bots/BotSecretRequests.ts";
import * as BotSecretUse from "../../../bots/BotSecretUse.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import { botTurnToolPolicy } from "../../../bots/toolPolicy.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import {
  BOT_CREATE_TOOL,
  BOT_KILL_SWITCH_TOOL,
  BOT_REQUEST_SECRET_TOOL,
  BOT_SECRETS_TOOL,
  BOT_LIST_TOOL,
  BOT_MESSAGE_OWNER_TOOL,
  BOT_MESSAGE_TOOL,
  BotFleetToolkit,
} from "./tools.ts";

export { BOT_CHANNEL, MAX_BOT_HOPS, formatBotAskerId } from "../../../bots/BotThreads.ts";

const INSTRUCTIONS_PREVIEW_MAX_CHARS = 200;

const previewInstructions = (instructions: string): string => {
  const normalized = instructions.trim().replaceAll(/\s+/gu, " ");
  const chars = Array.from(normalized);
  return chars.length <= INSTRUCTIONS_PREVIEW_MAX_CHARS
    ? normalized
    : `${chars.slice(0, INSTRUCTIONS_PREVIEW_MAX_CHARS).join("")}…`;
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const toFailure = (error: BotError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-allowed" || error.reason === "disabled-in-settings"
        ? "capability_denied"
        : error.reason === "failed"
          ? "orchestration_error"
          : "invalid_request",
    message: error.message,
  });

const botThreadsFailure = (error: BotThreads.BotThreadsReadError) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: error.message,
  });

/** Who asked for the calling thread's current turn, and that turn's message; none before a run. */
const currentTurn = Effect.fnUntraced(function* (
  threadId: ThreadId,
  shell: Pick<OrchestrationV2ThreadShell, "activeRunId" | "latestRunId"> | null,
) {
  const runId = shell?.activeRunId ?? shell?.latestRunId ?? null;
  if (runId === null) return undefined;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const botThreads = yield* BotThreads.BotThreads;
  const { runs } = yield* threads
    .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
    .pipe(Effect.mapError(unavailable));
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return undefined;
  const asker = yield* botThreads
    .askerForMessage(threadId, run.userMessageId)
    .pipe(Effect.mapError(botThreadsFailure));
  return { asker, messageId: run.userMessageId };
});

export const layer = McpToolAccess.toLayer(BotFleetToolkit, {
  [BOT_LIST_TOOL]: McpToolAccess.reads((params) =>
    Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
      const includeDisabled = params.includeDisabled === true;
      return {
        bots: listed.bots
          .filter((bot) => includeDisabled || bot.enabled)
          .map((bot) => ({
            id: bot.id,
            name: bot.name,
            kind: bot.kind,
            ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
            ...(bot.avatarColor === undefined ? {} : { avatarColor: bot.avatarColor }),
            ...(bot.avatarCharacter === undefined ? {} : { avatarCharacter: bot.avatarCharacter }),
            enabled: bot.enabled,
            instructionsPreview: previewInstructions(bot.instructions),
            ...(bot.brainPath === undefined ? {} : { brainPath: bot.brainPath }),
            ...(bot.latestThreadId === undefined ? {} : { latestThreadId: bot.latestThreadId }),
            modelSelection: bot.modelSelection,
          })),
      };
    }),
  ),

  [BOT_CREATE_TOOL]: McpToolAccess.writesWithCapability((params) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const botThreads = yield* BotThreads.BotThreads;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      if (scope.thread?.subagent === true) {
        return yield* denied("Subagent threads cannot create bots.");
      }
      const callerShell =
        scope.thread === undefined
          ? null
          : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.mapError(unavailable));
      if (callerShell?.lineage.relationshipToParent === "subagent") {
        return yield* denied("Subagent threads cannot create bots.");
      }

      const callerBot =
        scope.thread === undefined
          ? undefined
          : yield* botThreads
              .forThread(scope.thread.threadId)
              .pipe(Effect.mapError(botThreadsFailure));
      let modelSelection = params.modelSelection;
      if (modelSelection === undefined) {
        if (scope.thread === undefined) {
          return yield* invalid(
            "Pass `modelSelection` (instanceId and model) when creating a bot from outside a bot thread.",
          );
        }
        if (callerBot === undefined) {
          return yield* invalid(
            "Pass `modelSelection` (instanceId and model) when creating a bot from a non-bot thread.",
          );
        }
        const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
        const inherited = listed.bots.find((candidate) => candidate.id === callerBot.botId);
        if (inherited === undefined) {
          return yield* invalid(
            "Could not inherit `modelSelection` from the calling bot. Pass `modelSelection` explicitly.",
          );
        }
        modelSelection = inherited.modelSelection;
      }

      const wake = {
        mentions: params.wake?.mentions ?? true,
        directMessages: params.wake?.directMessages ?? true,
        routines: params.wake?.routines ?? true,
      };
      // A bot's new bot starts with what its maker has in this turn: full access only from a
      // full-access bot in a turn its owner started. A turn nobody asked is the owner's.
      const turn =
        callerBot === undefined || scope.thread === undefined
          ? undefined
          : yield* currentTurn(scope.thread.threadId, callerShell);
      const ownerTurn = turn === undefined || BotThreads.ownerGatewayTurn(turn.asker);
      if (!ownerTurn && params.allowTools?.includes(BOT_FULL_ACCESS_GLOB) === true) {
        return yield* denied(
          "Only a turn this bot's owner started can give a new bot full access. Name the tools it needs in `allowTools`.",
        );
      }
      const allow =
        params.allowTools ??
        (callerBot === undefined
          ? undefined
          : botTurnToolPolicy(callerBot.toolPolicy, { ownerTurn }).allow) ??
        DEFAULT_BOT_ALLOW_GLOBS;
      const deny =
        params.denyTools ??
        (params.allowTools === undefined ? callerBot?.toolPolicy.deny : []) ??
        [];

      const { bot } = yield* bots
        .upsert({
          name: params.name,
          kind: params.kind ?? "personal",
          ...(params.avatar === undefined ? {} : { avatar: params.avatar }),
          ...(params.avatarColor === undefined ? {} : { avatarColor: params.avatarColor }),
          ...(params.avatarCharacter === undefined
            ? {}
            : { avatarCharacter: params.avatarCharacter }),
          instructions: params.instructions,
          modelSelection,
          runtimeMode: params.runtimeMode ?? "full-access",
          toolPolicy: {
            mcpServers: params.mcpServers === undefined ? [] : [...params.mcpServers],
            allow: [...allow],
            deny: [...deny],
          },
          wake,
          enabled: params.enabled ?? true,
        })
        .pipe(Effect.mapError(toFailure));

      return {
        bot: {
          id: bot.id,
          name: bot.name,
          kind: bot.kind,
          ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
          ...(bot.avatarColor === undefined ? {} : { avatarColor: bot.avatarColor }),
          ...(bot.avatarCharacter === undefined ? {} : { avatarCharacter: bot.avatarCharacter }),
          enabled: bot.enabled,
          ...(bot.brainPath === undefined ? {} : { brainPath: bot.brainPath }),
          ...(bot.browserProfileId === undefined ? {} : { browserProfileId: bot.browserProfileId }),
          ...(bot.latestThreadId === undefined ? {} : { latestThreadId: bot.latestThreadId }),
        },
      };
    }),
  ),

  [BOT_MESSAGE_TOOL]: McpToolAccess.writesWithCapability((params) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const botThreads = yield* BotThreads.BotThreads;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      const callerBot =
        scope.thread === undefined
          ? undefined
          : yield* botThreads
              .forThread(scope.thread.threadId)
              .pipe(Effect.mapError(botThreadsFailure));
      const callerShell =
        scope.thread === undefined
          ? null
          : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.mapError(unavailable));

      if (callerBot !== undefined && callerBot.botId === params.botId) {
        return yield* invalid("A bot cannot message itself.");
      }

      let currentHop = 0;
      let callerAsker: BotAsker | undefined;
      if (callerBot !== undefined && scope.thread !== undefined) {
        const turn = yield* currentTurn(scope.thread.threadId, callerShell);
        if (turn !== undefined) {
          currentHop = BotThreads.parseBotAskerRoute(turn.asker).hop;
          callerAsker = turn.asker;
        }
      }

      const nextHop = currentHop + 1;
      if (nextHop > BotThreads.MAX_BOT_HOPS) {
        return yield* invalid(
          `Bot-to-bot message hop limit (${BotThreads.MAX_BOT_HOPS}) reached. Answer in your own reply instead of forwarding further.`,
        );
      }

      const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
      const target = listed.bots.find((candidate) => candidate.id === params.botId);
      if (target === undefined) {
        return yield* invalid(
          `Bot "${params.botId}" was not found. Call ${BOT_LIST_TOOL} to see available bots.`,
        );
      }

      const conversationKey =
        params.conversationKey ??
        (callerBot !== undefined
          ? `bot-chat:${callerBot.botId}`
          : scope.thread !== undefined
            ? `thread:${scope.thread.threadId}`
            : `client:${scope.client?.sessionId ?? scope.requestNamespace}`);

      const callerSenderId =
        callerBot !== undefined
          ? callerBot.botId
          : scope.thread !== undefined
            ? `thread:${scope.thread.threadId}`
            : `client:${scope.client?.sessionId ?? scope.requestNamespace}`;

      const callerDisplayName =
        callerBot !== undefined
          ? callerBot.name.trim() || callerBot.botId
          : scope.thread !== undefined
            ? callerShell?.title.trim() || `Thread ${scope.thread.threadId}`
            : scope.client?.label.trim() || "MCP client";

      // The owner's own personal bot, in a turn the owner started, speaks for the owner to another
      // of their personal bots. Recorded from the caller's turn, never from the message text.
      const ownerRooted =
        callerBot?.kind === "personal" &&
        target.kind === "personal" &&
        scope.thread?.subagent !== true &&
        callerShell?.lineage.relationshipToParent !== "subagent" &&
        callerAsker !== undefined &&
        BotThreads.ownerStarted(callerAsker);

      const woken = yield* bots
        .wake({
          botId: target.id,
          channel: BotThreads.BOT_CHANNEL,
          conversationKey,
          asker: {
            channel: BotThreads.BOT_CHANNEL,
            id: BotThreads.formatBotAskerId(callerSenderId, nextHop, scope.thread?.threadId),
            displayName: callerDisplayName,
            ...(ownerRooted ? { ownerRooted: true as const } : {}),
          },
          text: params.text,
        })
        .pipe(Effect.mapError(toFailure));

      // Mirrors BotService's delivery rule: a reply into a bot thread is one more hop.
      const replyDelivery =
        scope.thread === undefined
          ? `${target.name}'s reply stays in its own thread.`
          : callerBot !== undefined && nextHop >= BotThreads.MAX_BOT_HOPS
            ? `This was the last hop allowed, so ${target.name}'s reply stays in its own thread.`
            : `${target.name}'s reply will arrive in this thread automatically when it finishes. End your turn instead of waiting or polling.`;

      return {
        botId: target.id,
        botName: target.name,
        threadId: woken.threadId,
        conversationKey: woken.conversationKey,
        replyDelivery,
      };
    }),
  ),

  [BOT_MESSAGE_OWNER_TOOL]: McpToolAccess.writesWithCapability((params) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const botThreads = yield* BotThreads.BotThreads;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const random = yield* SecureRandom.SecureRandom;

      if (scope.thread === undefined) {
        return yield* denied(`Only a bot's own threads can call ${BOT_MESSAGE_OWNER_TOOL}.`);
      }
      const threadId = scope.thread.threadId;
      if (scope.thread.subagent === true) {
        return yield* denied(`Subagent threads cannot call ${BOT_MESSAGE_OWNER_TOOL}.`);
      }
      const callerShell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(unavailable));
      if (callerShell?.lineage.relationshipToParent === "subagent") {
        return yield* denied(`Subagent threads cannot call ${BOT_MESSAGE_OWNER_TOOL}.`);
      }
      const callerBot = yield* botThreads
        .forThread(threadId)
        .pipe(Effect.mapError(botThreadsFailure));
      if (callerBot === undefined) {
        return yield* denied(`Only a bot's own threads can call ${BOT_MESSAGE_OWNER_TOOL}.`);
      }

      const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
      const bot = listed.bots.find((candidate) => candidate.id === callerBot.botId);
      if (bot === undefined) {
        return yield* invalid("This thread's bot no longer exists.");
      }
      if (bot.latestThreadId === threadId) {
        return yield* invalid(
          `You are already in your main chat with your owner. Call send_to_user instead of ${BOT_MESSAGE_OWNER_TOOL}.`,
        );
      }

      const turn = yield* currentTurn(threadId, callerShell);
      if (turn === undefined) return yield* denied("Could not identify who asked for this turn.");
      if (BotThreads.parseBotAskerRoute(turn.asker).hop >= BotThreads.MAX_BOT_HOPS) {
        return yield* denied(
          `Bot-to-bot message hop limit (${BotThreads.MAX_BOT_HOPS}) reached. Answer in your own reply instead.`,
        );
      }

      const sourceLabel =
        turn.asker.channel === BotThreads.BOT_CHANNEL
          ? `from ${turn.asker.displayName}`
          : turn.messageId.startsWith(`bot-wake:${bot.id}:behaviour:proactive`)
            ? "from proactive check"
            : turn.asker.channel === BOT_T3_CHANNEL
              ? "from background thread"
              : `from ${turn.asker.displayName} on ${turn.asker.channel}`;

      const woke = yield* bots
        .wakeOwnerThread({
          asker: turn.asker,
          botId: bot.id,
          text: `[Action requested ${sourceLabel}]:\n\n${params.text}\n\nTake action if needed and update your owner with send_to_user if it warrants their attention.`,
          wakeId: `owner-msg:${yield* random.uuidV4()}`,
        })
        .pipe(Effect.mapError(toFailure));
      return { threadId: woke.threadId, delivered: true };
    }),
  ),
  [BOT_REQUEST_SECRET_TOOL]: McpToolAccess.writesWithCapability((params) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const botThreads = yield* BotThreads.BotThreads;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const requests = yield* BotSecretRequests.BotSecretRequests;
      if (scope.thread === undefined || scope.thread.subagent === true) {
        return yield* denied(`Only a bot's own threads can call ${BOT_REQUEST_SECRET_TOOL}.`);
      }
      const threadId = scope.thread.threadId;
      const callerBot = yield* botThreads
        .forThread(threadId)
        .pipe(Effect.mapError(botThreadsFailure));
      if (callerBot === undefined) {
        return yield* denied(`Only a bot's own threads can call ${BOT_REQUEST_SECRET_TOOL}.`);
      }
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      // The card is bound to whoever asked this turn; a turn nobody asked is the owner's.
      const turn = yield* currentTurn(threadId, shell);
      const request = yield* requests
        .create({
          botId: callerBot.botId,
          asker: turn?.asker ?? BotThreads.T3_OWNER_ASKER,
          threadId,
          keyName: params.keyName,
          serviceTitle: params.serviceTitle,
          approvedHost: params.approvedHost,
        })
        .pipe(Effect.mapError(toFailure));
      return { requestId: request.requestId, expiresAt: request.expiresAt };
    }),
  ),
  [BOT_SECRETS_TOOL]: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const botThreads = yield* BotThreads.BotThreads;
      const secretUse = yield* BotSecretUse.BotSecretUse;
      if (scope.thread === undefined || scope.thread.subagent === true) {
        return yield* denied(`Only a bot's own threads can call ${BOT_SECRETS_TOOL}.`);
      }
      const threadId = scope.thread.threadId;
      const callerBot = yield* botThreads
        .forThread(threadId)
        .pipe(Effect.mapError(botThreadsFailure));
      if (callerBot === undefined) {
        return yield* denied(`Only a bot's own threads can call ${BOT_SECRETS_TOOL}.`);
      }
      const secrets = yield* secretUse.saved(callerBot.botId).pipe(Effect.mapError(toFailure));
      return { secrets };
    }),
  ),
  [BOT_KILL_SWITCH_TOOL]: McpToolAccess.writes((params) =>
    BotSafety.BotSafety.pipe(
      Effect.flatMap((safety) => safety.killSwitch(params)),
      Effect.mapError(toFailure),
    ),
  ),
});
