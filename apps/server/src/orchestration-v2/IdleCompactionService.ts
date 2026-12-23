import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveCoordinatorRolloverSettings,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { evaluateCoordinatorContextStatus, isCoordinatorThread } from "./CoordinatorRollover.ts";
import * as CoordinatorRolloverService from "./CoordinatorRolloverService.ts";
import {
  driverSupportsNativeCompactionFallback,
  idleCompactionWindow,
  providerAdvertisesCompact,
  shouldDeferIdleCompactionToRollover,
} from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

/**
 * Sends `/compact` to idle compact-capable threads before cache expiry or session idle release;
 * Coordinator threads defer to Rollover when cold or triggered. In-memory timers reset on restart.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const backgroundCompactions = yield* BackgroundCompactions;
  const providerSessionsOpt = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const coordinatorRolloverOpt = yield* Effect.serviceOption(
    CoordinatorRolloverService.CoordinatorRolloverService,
  );

  const lookupServerProvider = Effect.fn("IdleCompactionService.lookupServerProvider")(function* (
    instanceId: ProviderInstanceId,
  ): Effect.fn.Return<ServerProvider | undefined> {
    if (Option.isNone(providerRegistryOpt)) return undefined;
    const providers = yield* providerRegistryOpt.value.getProviders.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProvider>),
    );
    return providers.find((candidate) => candidate.instanceId === instanceId);
  });

  /**
   * Cheap pre-check before reading full thread history so non-compacting providers do zero
   * extra database work. When a live session is available we still verify authoritatively below.
   */
  const canCompactBeforeHistoryRead = (input: {
    readonly driver: string | undefined;
    readonly provider: ServerProvider | undefined;
  }): boolean => {
    if (driverSupportsNativeCompactionFallback(input.driver)) return true;
    if (input.provider !== undefined) {
      if (providerAdvertisesCompact(input.provider)) return true;
      const reportedCommands =
        input.provider.slashCommands.length > 0 ||
        (input.provider.workspaceSnapshots?.some((snapshot) => snapshot.slashCommands.length > 0) ??
          false);
      if (reportedCommands) return false;
      return Option.isSome(providerSessionsOpt);
    }
    return Option.isSome(providerSessionsOpt);
  };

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

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          mode === "off" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const driver = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver
          : thread.providerInstanceId;
        const provider = yield* lookupServerProvider(thread.providerInstanceId);
        if (!canCompactBeforeHistoryRead({ driver, provider })) return;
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
          .filter((candidate) => candidate.status !== "cancelled" || candidate.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, candidate) =>
              latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const providerThread = records.providerThreads.find(
          (candidate) => candidate.id === records.thread.activeProviderThreadId,
        );
        if (providerThread === undefined) return;
        const liveSession =
          Option.isSome(providerSessionsOpt) && providerThread.providerSessionId !== null
            ? Option.getOrUndefined(
                yield* providerSessionsOpt.value
                  .get(providerThread.providerSessionId)
                  .pipe(Effect.orElseSucceed(() => Option.none())),
              )
            : undefined;
        if (liveSession !== undefined) {
          const canCompactLive = yield* ProviderAdapter.sessionCanCompactThread(
            liveSession,
            providerThread,
          );
          if (!canCompactLive) return;
        } else {
          const recordsProvider =
            records.thread.providerInstanceId === thread.providerInstanceId
              ? provider
              : yield* lookupServerProvider(records.thread.providerInstanceId);
          if (
            !driverSupportsNativeCompactionFallback(providerThread.driver) &&
            !providerAdvertisesCompact(recordsProvider)
          )
            return;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs, {
          sessionIdleTimeoutMs: liveSession?.idleTimeoutMs,
        });
        if (window?.runId !== run.id) return;
        // Avoid cold-starting an exited process solely to run threshold-based idle compaction.
        if (
          window.reason === "idleThreshold" &&
          Option.isSome(providerSessionsOpt) &&
          liveSession === undefined
        )
          return;
        const providerDisplayName =
          current.providerInstances[records.thread.modelSelection.instanceId]?.displayName;
        if (isCoordinatorThread(records.thread, providerDisplayName)) {
          const rolloverSettings = resolveCoordinatorRolloverSettings(
            current,
            records.thread.projectId,
          );
          if (rolloverSettings.enabled) {
            const rolloverStatus = Option.isSome(coordinatorRolloverOpt)
              ? yield* coordinatorRolloverOpt.value
                  .getStatus(threadId)
                  .pipe(Effect.orElseSucceed(() => null))
              : evaluateCoordinatorContextStatus({
                  records: { ...records, subagents: [] },
                  settings: current,
                  rollingSummary: null,
                  nowMs,
                });
            if (shouldDeferIdleCompactionToRollover(rolloverStatus)) return;
          }
        }
        // The next scheduled run would miss the cache/session window, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        // A copy still being prepared answers this /compact once ready; a second compaction now
        // would discard it. If it is dropped instead, the next pass sends a plain /compact.
        // Past the cache expiry the window closes, so a copy that never settles sends nothing.
        if (records.thread.activeProviderThreadId !== null) {
          const waited = yield* backgroundCompactions
            .settled(records.thread.activeProviderThreadId)
            .pipe(Effect.timeoutOption(Duration.millis(window.endMs - nowMs)));
          if (Option.isNone(waited) || waited.value) continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${run.id}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${run.id}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: window.reason,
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
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
