import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  botLaneTargetThreadId,
  isBotLaneThreadId,
  type OrchestrationV2WorkflowOrigin,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as BotLaneStateStore from "../assistant/BotLaneStateStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { IDLE_COMPACTION_MESSAGE_ID_PREFIX, idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { routineSpan } from "@t3tools/shared/observability";

/** Bot itself, or a top-level thread Bot supervises, so its lane should be flushed before compaction. */
function isBotLaneTarget(
  settings: {
    readonly botEnabled: boolean;
    readonly botThreadId: ThreadId | null;
    readonly botGlobalSupervision: boolean;
    readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
    readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
  },
  thread: {
    readonly id: ThreadId;
    readonly lineage: {
      readonly relationshipToParent: string | null;
      readonly sideChat?: boolean | undefined;
    };
    readonly workflowRun?: OrchestrationV2WorkflowOrigin | undefined;
  },
): boolean {
  if (!settings.botEnabled || settings.botThreadId === null) return false;
  if (thread.id === settings.botThreadId) return true;
  // A lane's own file is not authoritative; its target's lane is flushed instead.
  if (isBotLaneThreadId(thread.id)) return false;
  if (settings.botExcludedThreadIds.includes(thread.id)) return false;
  if (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true) {
    return false;
  }
  // Workflow runs supervise their own steps; the watchdog leaves their lanes alone.
  if (thread.workflowRun !== undefined) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
}

/**
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away when its scheduled task fires again after expiry (Codex's cache never expires). Timers
 * live in memory, so a restart skips compactions still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const laneStore = yield* Effect.serviceOption(BotLaneStateStore.BotLaneStateStore);

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    if (
      task === null ||
      !task.enabled ||
      task.threadId !== threadId ||
      scheduledTaskThreadMode(task) !== "continue" ||
      task.nextRunAt === null
    )
      return null;
    const nextRunMs = Date.parse(task.nextRunAt);
    return Number.isFinite(nextRunMs) ? nextRunMs : null;
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue", {
    attributes: routineSpan,
  })(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          !claudeInstance ||
          mode === "off" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const nextRunMs = yield* nextScheduledRunMs(threadId, run.userMessageId);
        if (mode !== "beforeCacheExpires" && nextRunMs === null) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [run.id],
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const recordsMode = resolveIdleCompaction(current, records.thread.providerInstanceId);
        if (
          recordsMode === "off" ||
          (recordsMode !== "beforeCacheExpires" && nextRunMs === null) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== run.id) return;
        // The next scheduled run would miss the cache, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          compactNow &&
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        if (Option.isSome(laneStore)) {
          // A supervision lane compacts its target's lane; an ordinary thread compacts its own.
          // With the Bot disabled, a leftover lane thread must not keep writing lane files.
          const laneThreadId =
            current.botEnabled && isBotLaneThreadId(records.thread.id)
              ? botLaneTargetThreadId(records.thread.id)
              : null;
          if (laneThreadId !== null || isBotLaneTarget(current, records.thread)) {
            yield* laneStore.value
              .flushBeforeCompaction(laneThreadId ?? threadId, "idle_compaction")
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Bot lane flush before idle compaction failed", {
                        threadId: laneThreadId ?? threadId,
                        cause,
                      }),
                ),
              );
          }
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${run.id}`),
          messageId: MessageId.make(`${IDLE_COMPACTION_MESSAGE_ID_PREFIX}${threadId}:${run.id}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
