import {
  type BotError,
  type BotRoutineProposal,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotRoutines from "../../../bots/BotRoutines.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotRoutinesToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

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

/** Who the calling thread's current turn acts for; a turn nobody asked is the owner's. */
const currentAsker = Effect.fnUntraced(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const botThreads = yield* BotThreads.BotThreads;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const runId = shell?.activeRunId ?? shell?.latestRunId ?? null;
  if (runId === null) return BotThreads.T3_OWNER_ASKER;
  const { runs } = yield* threads
    .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
    .pipe(Effect.orElseSucceed(() => ({ runs: [] as const })));
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return BotThreads.T3_OWNER_ASKER;
  return yield* botThreads
    .askerForMessage(threadId, run.userMessageId)
    .pipe(Effect.orElseSucceed(() => BotThreads.T3_OWNER_ASKER));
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
      const threadId = scope.thread?.threadId;
      const botId = threadId === undefined ? undefined : yield* routines.botForThread(threadId);
      if (botId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a bot's own thread can manage its routines.",
        });
      }
      const needTask = () =>
        params.taskId === undefined
          ? Effect.fail(invalid(`\`${params.action}\` needs \`taskId\`.`))
          : Effect.succeed(params.taskId);
      switch (params.action) {
        case "list":
          return { routines: yield* routines.botList(botId).pipe(Effect.mapError(toFailure)) };
        case "save": {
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
          const asker = yield* currentAsker(threadId!);
          const proposal = yield* routines
            .propose(botId, {
              routines: params.routines,
              reason: params.reason,
              requestedBy: asker.displayName,
              threadId: threadId!,
            })
            .pipe(Effect.mapError(toFailure));
          // The owner gets it in their main chat; a proposal from that chat is already there.
          const bots = yield* BotService.BotService;
          const listed = yield* bots.list().pipe(Effect.mapError(toFailure));
          const bot = listed.bots.find((candidate) => candidate.id === botId);
          if (bot !== undefined && bot.latestThreadId !== threadId) {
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
