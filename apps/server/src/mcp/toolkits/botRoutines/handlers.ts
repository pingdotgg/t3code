import {
  BOT_T3_CHANNEL,
  type BotAsker,
  type BotError,
  type BotKind,
} from "@t3tools/contracts/bots";
import { type BotRoutineProposal } from "@t3tools/contracts/botRoutineProposals";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as BotRoutines from "../../../bots/BotRoutines.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { TEAM_RELAY_BOT_CHANNEL } from "../../../teamRelay/wakeProof.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { BotRoutinesToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const toFailure = (error: BotError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-allowed"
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

const isLocalT3Owner = (asker: BotAsker) =>
  asker.channel === BOT_T3_CHANNEL && asker.id === BotThreads.T3_OWNER_ASKER.id;

const canMutateRoutines = (kind: BotKind, asker: BotAsker) =>
  isLocalT3Owner(asker) || BotThreads.mayChangeRoutines(kind, asker);

/** Who the calling thread's active turn acts for; fails closed when the turn or asker can't be verified. */
const activeAsker = Effect.fnUntraced(function* (
  caller: NonNullable<McpInvocationContext.McpInvocationScope["thread"]>,
  shell: Pick<OrchestrationV2ThreadShell, "activeRunId">,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const botThreads = yield* BotThreads.BotThreads;
  const runId = shell.activeRunId;
  if (runId === null) {
    return yield* denied("This action requires an active turn in a top-level bot thread.");
  }
  const { runs } = yield* threads
    .getThreadRecords(caller.threadId, ["runs"], { runIds: [runId] })
    .pipe(Effect.mapError(unavailable));
  const run = runs.find((candidate) => candidate.id === runId);
  if (
    run === undefined ||
    (run.providerInstanceId !== undefined && run.providerInstanceId !== caller.providerInstanceId)
  ) {
    return yield* denied("Could not verify the active turn for this routine call.");
  }
  return yield* botThreads
    .askerForMessage(caller.threadId, run.userMessageId)
    .pipe(Effect.mapError(botThreadsFailure));
});

const proposalText = (proposal: BotRoutineProposal) =>
  [
    `[Routine proposal from ${proposal.requestedBy}, waiting for your owner]:`,
    ...(proposal.reason === null ? [] : [proposal.reason]),
    ...proposal.routines.map(
      (routine) =>
        `- ${routine.taskId === undefined ? "New" : `Change ${routine.taskId}`}: ${routine.title}`,
    ),
    "Tell your owner in a sentence or two what this proposal would set up. They approve or discard it with the buttons above this chat. You can't approve it yourself, and don't ask them to type anything.",
  ].join("\n");

export const layer = McpToolAccess.toLayer(BotRoutinesToolkit, {
  // A bot changes only its own routines, which the service checks; its thread is the caller.
  bot_routines: McpToolAccess.actsAsCaller((params) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const routines = yield* BotRoutines.BotRoutines;
      const botThreads = yield* BotThreads.BotThreads;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const caller = scope.thread;
      if (caller === undefined || caller.subagent === true) {
        return yield* denied("Only a bot's own thread can manage its routines.");
      }
      const threadId = caller.threadId;
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        shell.lineage.relationshipToParent === "subagent"
      ) {
        return yield* denied("Only a bot's own thread can manage its routines.");
      }
      const bot = yield* botThreads.forThread(threadId).pipe(Effect.mapError(botThreadsFailure));
      if (bot === undefined) {
        return yield* denied("Only a bot's own thread can manage its routines.");
      }
      if (!bot.enabled) {
        return yield* denied("This bot is disabled.");
      }
      const botId = bot.botId;
      const asker = yield* activeAsker(caller, shell);
      // A personal DM is owner-only, including its schedule, prompts and routine notes.
      if (
        bot.kind === "personal" &&
        asker.channel === TEAM_RELAY_BOT_CHANNEL &&
        !BotThreads.isVerifiedOwnerDmAsker(asker)
      ) {
        return yield* denied("Sign back in to TruSphere as this bot's owner to access routines.");
      }
      const requireMutationAllowed = canMutateRoutines(bot.kind, asker)
        ? Effect.void
        : denied(
            "Only the owner can change routines directly. Use bot_routines with action `propose` to send the owner a proposal for approval.",
          );
      const needTask = () =>
        params.taskId === undefined
          ? Effect.fail(invalid(`\`${params.action}\` needs \`taskId\`.`))
          : Effect.succeed(params.taskId);
      switch (params.action) {
        case "list":
          return { routines: yield* routines.botList(botId).pipe(Effect.mapError(toFailure)) };
        case "save": {
          yield* requireMutationAllowed;
          if (
            params.title === undefined ||
            params.prompt === undefined ||
            params.schedule === undefined
          ) {
            return yield* invalid("`save` needs `title`, `prompt` and `schedule`.");
          }
          const routine = yield* routines
            .botSave(botId, {
              ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
              title: params.title,
              prompt: params.prompt,
              schedule: params.schedule,
              ...(params.timeZone === undefined ? {} : { timeZone: params.timeZone }),
              ...(params.expiresAt === undefined ? {} : { expiresAt: params.expiresAt }),
              ...(params.runsRemaining === undefined
                ? {}
                : { runsRemaining: params.runsRemaining }),
              ...(params.modelOverride === undefined
                ? {}
                : { modelOverride: params.modelOverride }),
              ...(params.costCapUsd === undefined ? {} : { costCapUsd: params.costCapUsd }),
            })
            .pipe(Effect.mapError(toFailure));
          return { routine };
        }
        case "pause":
        case "resume": {
          yield* requireMutationAllowed;
          const taskId = yield* needTask();
          if (params.action === "pause" && params.reason === undefined) {
            return yield* invalid("`pause` needs a `reason`, shown to your owner.");
          }
          const routine = yield* routines
            .botSetEnabled(botId, {
              taskId,
              enabled: params.action === "resume",
              reason: params.reason ?? "resumed",
            })
            .pipe(Effect.mapError(toFailure));
          return { routine };
        }
        case "delete": {
          yield* requireMutationAllowed;
          yield* routines.botDelete(botId, yield* needTask()).pipe(Effect.mapError(toFailure));
          return {};
        }
        case "read_memory": {
          const taskId = yield* needTask();
          return {
            memory: yield* routines.readMemory(botId, taskId).pipe(Effect.mapError(toFailure)),
          };
        }
        case "propose": {
          if (params.routines === undefined) {
            return yield* invalid("`propose` needs `routines`.");
          }
          const proposal = yield* routines
            .propose(botId, {
              routines: params.routines,
              reason: params.reason,
              requestedBy: asker.displayName,
              threadId,
            })
            .pipe(Effect.mapError(toFailure));
          // The owner gets it in their main chat; a proposal from that chat is already there.
          const bots = yield* BotService.BotService;
          const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
          const listedBot = listed.bots.find((candidate) => candidate.id === botId);
          if (listedBot !== undefined && listedBot.latestThreadId !== threadId) {
            yield* bots
              .wakeOwnerThread({
                asker,
                botId,
                text: proposalText(proposal),
                wakeId: proposal.id,
              })
              .pipe(Effect.mapError(toFailure));
          }
          return { proposal };
        }
        case "write_memory": {
          yield* requireMutationAllowed;
          const taskId = yield* needTask();
          yield* routines
            .writeMemory(botId, taskId, params.memory ?? "")
            .pipe(Effect.mapError(toFailure));
          return {};
        }
      }
    }),
  ),
});
