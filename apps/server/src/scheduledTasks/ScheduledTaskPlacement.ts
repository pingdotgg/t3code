import {
  OrchestratorMcpThreadReadResult,
  ScheduledTaskError,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as HostPlacement from "../peer/HostPlacement.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";

/** A linked machine that does not answer by then is left out of this fire. */
const PROBE_TIMEOUT = Duration.seconds(15);
const LAUNCH_TIMEOUT = Duration.minutes(1);
export interface PlacedRun {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly threadId: ThreadId;
}

/** How far a fire's chat has got: settled or archived, running, and when it last moved. */
export interface RunActivity {
  readonly closed: boolean;
  readonly running: boolean;
  readonly lastActivityAtMs: number | null;
}

/**
 * Places one fire of a load-balanced task. It starts the fire's chat on the least busy linked
 * machine that has the task's repository and driver, and returns where. It returns nothing when
 * this server is the least busy or no linked machine can take the fire; the fire then runs here.
 */
export class ScheduledTaskPlacement extends Context.Reference<{
  readonly launchElsewhere: (input: {
    readonly task: ScheduledTask;
    readonly prompt: string;
    readonly fireKey: string;
  }) => Effect.Effect<Option.Option<PlacedRun>, ScheduledTaskError>;
  /** A placed fire's chat as its machine reports it; none when that machine or chat is gone. */
  readonly readPlacedRun: (input: {
    readonly task: ScheduledTask;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<Option.Option<RunActivity>>;
  /** Settles a placed fire's finished chat on its machine; a failure only leaves it open. */
  readonly settlePlacedRun: (input: {
    readonly task: ScheduledTask;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<void>;
}>("t3/scheduledTasks/ScheduledTaskPlacement", {
  defaultValue: () => ({
    launchElsewhere: () => Effect.succeedNone,
    readPlacedRun: () => Effect.succeedNone,
    settlePlacedRun: () => Effect.void,
  }),
}) {}

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const placement = yield* HostPlacement.HostPlacement;

  const launchElsewhere = Effect.fn("ScheduledTaskPlacement.launchElsewhere")(function* (input: {
    readonly task: ScheduledTask;
    readonly prompt: string;
    readonly fireKey: string;
  }) {
    const { task } = input;
    // A worktree path on this machine means nothing on another one.
    if (task.workspaceStrategy.type === "existing_worktree") return Option.none<PlacedRun>();
    const chosen = yield* placement.choose({
      projectId: task.projectId,
      instanceId: task.modelSelection.instanceId,
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
      probeTimeout: PROBE_TIMEOUT,
      reuseProbesFor: Duration.zero,
    });
    if (Option.isNone(chosen)) return Option.none<PlacedRun>();
    const offer = chosen.value;

    // The fire's key makes a retry, or a reply lost on the way back, replay the same launch.
    // The task's own modes travel as the call's limits, so the machine there holds the chat to them.
    const launched = yield* peers
      .call({
        environmentId: offer.link.environmentId,
        tool: "t3_thread_launch",
        arguments: {
          projectId: offer.projectId,
          title: task.title,
          modelSelection: { ...task.modelSelection, instanceId: offer.instanceId },
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          workspaceStrategy: task.workspaceStrategy,
          message: input.prompt,
          clientRequestId: `scheduled-task:${input.fireKey}`,
        },
        limits: { runtimeMode: task.runtimeMode, interactionMode: task.interactionMode },
        scheduledTaskId: task.id,
        success: ProjectToolkit.tools.t3_thread_launch.successSchema,
      })
      .pipe(
        Effect.retry({ times: 1, while: HostPlacement.mayHaveStarted }),
        Effect.timeoutOption(LAUNCH_TIMEOUT),
        Effect.result,
      );
    if (Result.isSuccess(launched) && Option.isSome(launched.success)) {
      const { threadId } = launched.success.value;
      yield* Effect.logInfo("scheduled-task-placement.launched", {
        taskId: task.id,
        environmentId: offer.link.environmentId,
        threadId,
      });
      return Option.some<PlacedRun>({
        environmentId: offer.link.environmentId,
        label: offer.link.label,
        threadId,
      });
    }
    // A refusal there started nothing, so the fire runs here instead.
    if (Result.isFailure(launched) && !HostPlacement.mayHaveStarted(launched.failure)) {
      yield* Effect.logWarning("scheduled-task-placement.refused", {
        taskId: task.id,
        environmentId: offer.link.environmentId,
        failure: launched.failure,
      });
      return Option.none<PlacedRun>();
    }
    // A timeout or dropped reply may hide a chat that did start there, and starting one here
    // as well would run the task twice.
    return yield* new ScheduledTaskError({
      taskId: task.id,
      message: `Could not confirm the run started on ${offer.link.label}; it may be running there.`,
    });
  });

  const readPlacedRun = Effect.fn("ScheduledTaskPlacement.readPlacedRun")(function* (input: {
    readonly task: ScheduledTask;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) {
    const read = yield* peers
      .call({
        environmentId: input.environmentId,
        tool: "t3_thread_read",
        arguments: { threadId: input.threadId, limit: 1, runLimit: 1 },
        limits: {
          runtimeMode: input.task.runtimeMode,
          interactionMode: input.task.interactionMode,
        },
        success: OrchestratorMcpThreadReadResult,
      })
      .pipe(Effect.timeoutOption(PROBE_TIMEOUT), Effect.result);
    if (Result.isSuccess(read) && Option.isSome(read.success)) {
      const { thread, recentRuns } = read.success.value;
      const latest = recentRuns[0];
      const moments = [latest?.requestedAt, latest?.startedAt, latest?.completedAt].flatMap(
        (moment) => (moment == null ? [] : [Date.parse(moment)]),
      );
      return Option.some<RunActivity>({
        closed: thread.archived || thread.settled,
        running:
          thread.activeRunId !== null ||
          backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
        lastActivityAtMs: moments.length === 0 ? null : Math.max(...moments),
      });
    }
    yield* Effect.logWarning("scheduled-task-placement.previous-run-unreadable", {
      taskId: input.task.id,
      environmentId: input.environmentId,
      threadId: input.threadId,
      failure: Result.isFailure(read) ? read.failure : "timed out",
    });
    return Option.none<RunActivity>();
  });

  const settlePlacedRun = Effect.fn("ScheduledTaskPlacement.settlePlacedRun")(function* (input: {
    readonly task: ScheduledTask;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) {
    const settled = yield* peers
      .call({
        environmentId: input.environmentId,
        tool: "t3_thread_organize",
        arguments: { threadId: input.threadId, action: "settle" },
        limits: {
          runtimeMode: input.task.runtimeMode,
          interactionMode: input.task.interactionMode,
        },
        success: Schema.Unknown,
      })
      .pipe(Effect.timeoutOption(PROBE_TIMEOUT), Effect.result);
    if (Result.isSuccess(settled) && Option.isSome(settled.success)) return;
    yield* Effect.logWarning("scheduled-task-placement.previous-run-settle-failed", {
      taskId: input.task.id,
      environmentId: input.environmentId,
      threadId: input.threadId,
      failure: Result.isFailure(settled) ? settled.failure : "timed out",
    });
  });

  return { launchElsewhere, readPlacedRun, settlePlacedRun };
});

export const layer = Layer.effect(ScheduledTaskPlacement, make);
