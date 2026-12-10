import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  idleCompactionWindow,
  isIdleCompactionDriver,
  requiresAdvertisedCompactCommand,
} from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingIdleCompactions from "./PendingIdleCompactions.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);
const isOrchestratorProjectionError = Schema.is(Orchestrator.OrchestratorProjectionError);

function isThreadNotFoundError(error: unknown): boolean {
  return (
    isProjectionStoreThreadNotFoundError(error) ||
    (isOrchestratorProjectionError(error) && isProjectionStoreThreadNotFoundError(error.cause))
  );
}

/**
 * Sends `/compact` to an idle thread on a compaction-capable provider shortly before its
 * prompt cache expires, or right away when its scheduled task fires again after expiry
 * (Codex's cache never expires). Waiting deadlines persist in SQLite and are restored on
 * server restart.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId | undefined,
  ) {
    if (userMessageId === undefined) return null;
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
  const pending = yield* Effect.serviceOption(PendingIdleCompactions.PendingIdleCompactions);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);

  const clearPending = (threadId: ThreadId) =>
    Option.isSome(pending) ? pending.value.remove(threadId) : Effect.void;
  const clearPendingForRun = (threadId: ThreadId, runId: RunId) =>
    Option.isSome(pending) ? pending.value.removeForRun(threadId, runId) : Effect.void;
  const savePending = (entry: PendingIdleCompactions.PendingIdleCompaction) =>
    Option.isSome(pending) ? pending.value.upsert(entry) : Effect.void;
  const resolveThreadCwd = (
    thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
  ): Effect.Effect<string | null> =>
    thread.worktreePath !== null
      ? Effect.succeed(thread.worktreePath)
      : Option.isNone(projects)
        ? Effect.succeed(null)
        : projects.value.get(thread.projectId).pipe(
            Effect.map(
              Option.match({
                onNone: () => null,
                onSome: (project) => project.workspaceRoot,
              }),
            ),
            Effect.orElseSucceed(() => null),
          );
  const isCompactCommandAdvertised = (
    instanceId: ProviderInstanceId,
    cwd: string | null,
  ): Effect.Effect<boolean> =>
    Option.isNone(providerRegistry)
      ? Effect.succeed(false)
      : providerRegistry.value.getProviders.pipe(
          Effect.map((providers) => {
            const provider = providers.find((candidate) => candidate.instanceId === instanceId);
            if (provider === undefined) return false;
            const workspaceCommands =
              cwd === null
                ? undefined
                : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)
                    ?.slashCommands;
            return (workspaceCommands ?? provider.slashCommands).some(
              (command) => command.name === "compact",
            );
          }),
          Effect.orElseSucceed(() => false),
        );

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      // Restored timers know only the run id.
      completedRun: { readonly id: RunId; readonly userMessageId?: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const driver = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver
          : thread.providerInstanceId;
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        const compactCommandAdvertised =
          driver !== undefined && requiresAdvertisedCompactCommand(driver)
            ? yield* isCompactCommandAdvertised(
                thread.providerInstanceId,
                yield* resolveThreadCwd(thread),
              )
            : true;
        if (
          driver === undefined ||
          !isIdleCompactionDriver(driver) ||
          !compactCommandAdvertised ||
          mode === "off" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          yield* clearPendingForRun(threadId, run.id);
          return;
        }
        const nextRunMs = yield* nextScheduledRunMs(threadId, run.userMessageId);
        if (mode !== "beforeCacheExpires" && nextRunMs === null) {
          yield* clearPendingForRun(threadId, run.id);
          return;
        }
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
            turnItemStatuses: ["pending", "running", "waiting"],
            includeLatestCompletedCompaction: true,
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
        const recordDriver = Object.hasOwn(
          current.providerInstances,
          records.thread.providerInstanceId,
        )
          ? current.providerInstances[records.thread.providerInstanceId]?.driver
          : records.thread.providerInstanceId;
        const recordCompactCommandAdvertised =
          records.thread.providerInstanceId === thread.providerInstanceId &&
          records.thread.worktreePath === thread.worktreePath &&
          records.thread.projectId === thread.projectId
            ? compactCommandAdvertised
            : recordDriver !== undefined && requiresAdvertisedCompactCommand(recordDriver)
              ? yield* isCompactCommandAdvertised(
                  records.thread.providerInstanceId,
                  yield* resolveThreadCwd(records.thread),
                )
              : true;
        if (
          recordDriver === undefined ||
          !isIdleCompactionDriver(recordDriver) ||
          !recordCompactCommandAdvertised ||
          recordsMode === "off" ||
          (recordsMode !== "beforeCacheExpires" && nextRunMs === null) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        ) {
          yield* clearPendingForRun(threadId, run.id);
          return;
        }
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          yield* clearPendingForRun(threadId, run.id);
          run = latestRun;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs, {
          compactCommandAdvertised: recordCompactCommandAdvertised,
        });
        if (window?.runId !== run.id) {
          yield* clearPendingForRun(threadId, run.id);
          return;
        }
        // The next scheduled run would miss the cache, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
        if (!compactNow && recordsMode !== "beforeCacheExpires") {
          yield* clearPendingForRun(threadId, run.id);
          return;
        }
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          compactNow &&
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        if (!compactNow && nowMs < window.startMs) {
          yield* savePending({
            threadId,
            runId: run.id,
            compactAtMs: window.startMs,
            expiresAtMs: window.endMs,
          });
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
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
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        yield* clearPendingForRun(threadId, run.id);
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          (isThreadNotFoundError(cause) ? clearPending(threadId) : Effect.void).pipe(
            Effect.andThen(Effect.logWarning("idle compaction skipped", { threadId, cause })),
          ),
        ),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Effect.gen(function* () {
        // Subscribe before loading persisted timers so live completions are not missed, and run
        // restored fibers with `onlyIfMissing` so they never clobber a live timer for the thread.
        const streamFiber = yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
            : Effect.void,
        ).pipe(Effect.forkChild({ startImmediately: true }));
        if (Option.isSome(pending)) {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const restored = yield* pending.value.listPending(nowMs);
          yield* Effect.forEach(
            restored,
            (entry) =>
              compactWhenDue(entry.threadId, { id: entry.runId }).pipe(
                FiberMap.run(timers, entry.threadId, { onlyIfMissing: true }),
              ),
            { discard: true },
          );
        }
        yield* Fiber.join(streamFiber);
      }),
    );
  });
  return { start };
});
