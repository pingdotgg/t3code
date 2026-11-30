import {
  CommandId,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestrationV2AppThread,
  type OrchestratorMcpImportedBot,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  ThreadHandoffError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import * as BotService from "../../bots/BotService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";

/** What the moved Bot starts with there. */
export const BOT_CONTINUATION =
  "You were just moved here from another machine, with your conversation, notes and routines. Your workers stayed there and are no longer yours; start new ones here. Webhook routines arrive switched off, since their address changed and any signing secret stayed behind: tell the user which ones need setting up again.";

/**
 * A Bot's own state on a move: its notes and routines go with it. Its workers stay where they
 * are, so a Bot moves only while none of them is working, and the copy left behind is archived,
 * which hands them back to the thread list.
 */
export class HandoffBot extends Context.Service<
  HandoffBot,
  {
    /** Why the Bot cannot move yet, or null. */
    readonly blocker: (threadId: ThreadId) => Effect.Effect<string | null>;
    readonly pack: (
      thread: OrchestrationV2AppThread,
    ) => Effect.Effect<OrchestratorMcpImportedBot, ThreadHandoffError>;
    /** Writes what `pack` carried into the Bot thread created here. Safe to repeat. */
    readonly unpack: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly bot: OrchestratorMcpImportedBot;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** Ends the copy left behind: its routines stop and its workers go back to the thread list. */
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/HandoffBot") {}

/** A webhook's address and secret belong to this machine; it arrives without either, switched off. */
const routineSchedule = (
  schedule: ScheduledTask["schedule"],
): { readonly schedule: ScheduledTaskUpsertSchedule; readonly keepsEnabled: boolean } => {
  switch (schedule.type) {
    case "webhook": {
      const { signature: _signature, ...rest } = schedule;
      return { schedule: rest, keepsEnabled: false };
    }
    case "interval":
      return {
        schedule: { type: "interval", everyMs: Math.max(schedule.everyMs, 60_000) },
        keepsEnabled: true,
      };
    default:
      return { schedule, keepsEnabled: true };
  }
};

const make = Effect.gen(function* () {
  const bots = yield* BotService.BotService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const failed = (message: string) => () => new ThreadHandoffError({ reason: "failed", message });

  const blocker: HandoffBot["Service"]["blocker"] = (threadId) =>
    projections.getShellSnapshot().pipe(
      Effect.map(({ threads: shells }) => {
        const working = shells.filter(
          (shell) =>
            shell.groupedUnderThreadId === threadId &&
            shell.archivedAt === null &&
            (shell.activeRunId !== null ||
              backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])),
        ).length;
        return working === 0
          ? null
          : `${working === 1 ? "A worker is" : `${working} workers are`} still working. Their work stays on this machine, so move the Bot once they finish.`;
      }),
      Effect.orElseSucceed(() => null),
    );

  const pack: HandoffBot["Service"]["pack"] = Effect.fn("HandoffBot.pack")(function* (thread) {
    const files = yield* bots
      .readFiles({ threadId: thread.id })
      .pipe(Effect.mapError(failed("The Bot's notes could not be read.")));
    const notes = yield* Effect.forEach(files.notes, ({ slug }) =>
      bots
        .readNote({ threadId: thread.id, slug })
        .pipe(Effect.mapError(failed("The Bot's notes could not be read."))),
    );
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(Effect.mapError(failed("The Bot's routines could not be read.")));
    const routines = tasks
      // A one-off that already ran has nothing left to do.
      .filter(
        (task) =>
          task.threadId === thread.id && (task.schedule.type !== "once" || task.nextRunAt !== null),
      )
      .map((task) => {
        const { schedule, keepsEnabled } = routineSchedule(task.schedule);
        return {
          title: task.title,
          prompt: task.prompt,
          enabled: task.enabled && keepsEnabled,
          schedule,
          ...(task.threadMode === "fresh_session" ? { freshSession: true as const } : {}),
        };
      });
    return {
      config: thread.botConfig!,
      ...(thread.toolOverrides === undefined ? {} : { toolOverrides: thread.toolOverrides }),
      preferences: files.preferences,
      notes: notes.map(({ slug, title, summary, body }) => ({ slug, title, summary, body })),
      routines,
    };
  });

  const unpack: HandoffBot["Service"]["unpack"] = Effect.fn("HandoffBot.unpack")(function* (input) {
    const { threadId, bot } = input;
    const refused = (error: { readonly message: string }) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
    yield* bots
      .writePreferences({ threadId, contents: bot.preferences })
      .pipe(Effect.mapError(refused));
    yield* Effect.forEach(
      bot.notes,
      (note) => bots.writeNote({ threadId, ...note }).pipe(Effect.mapError(refused)),
      { discard: true },
    );
    yield* Effect.forEach(
      bot.routines,
      (routine, index) =>
        scheduledTasks
          .upsert({
            // The same id on every attempt, so a retried move rewrites rather than duplicates.
            commandId: CommandId.make(`command:handoff-bot:${threadId}:routine:${index}`),
            title: routine.title,
            prompt: routine.prompt,
            enabled: routine.enabled,
            schedule: routine.schedule,
            projectId: input.projectId,
            threadId,
            threadMode: routine.freshSession ? "fresh_session" : "continue",
            workspaceStrategy: { type: "root" },
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError(refused)),
      { discard: true },
    );
  });

  const release: HandoffBot["Service"]["release"] = Effect.fn("HandoffBot.release")(
    function* (threadId) {
      yield* scheduledTasks.deleteForThread(threadId);
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`command:handoff-bot:${threadId}:archive`),
        threadId,
      });
    },
    // The Bot already lives there; what is left here only stays visible.
    Effect.ignoreCause({ log: true }),
  );

  return HandoffBot.of({ blocker, pack, unpack, release });
});

export const layer = Layer.effect(HandoffBot, make);
