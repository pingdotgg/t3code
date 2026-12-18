import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  isSpentQuotaMessage,
  resolveUsageLimitFailover,
  type UsageLimitSpentMark,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** How long an instance that failed without a reported reset is skipped as a switch target. */
const DEFAULT_SPENT_COOLDOWN_MINUTES = 60;
/** The same for a spent prepaid balance or quota, which comes back on a refill, not a reset. */
const SPENT_QUOTA_COOLDOWN_MINUTES = 6 * 60;
/** The sweep leaves older failures alone, like an overdue limit recovery. */
const FAILOVER_SWEEP_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FAILOVER_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
const REMEMBERED_RUN_IDS = 2_000;

function remember(seen: Set<RunId>, runId: RunId): void {
  seen.add(runId);
  if (seen.size <= REMEMBERED_RUN_IDS) return;
  const oldest = seen.values().next();
  if (!oldest.done) seen.delete(oldest.value);
}

function laterIso(left: string | null | undefined, right: string): string {
  if (left == null) return right;
  const leftMs = Date.parse(left);
  return Number.isFinite(leftMs) && leftMs > Date.parse(right) ? left : right;
}

function instanceLabel(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
): string {
  const displayName = providers
    .find((entry) => entry.instanceId === instanceId)
    ?.displayName?.trim();
  return displayName && displayName.length > 0 ? displayName : instanceId;
}

export const makeFailoverHandler = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const spentInstances = new Map<ProviderInstanceId, UsageLimitSpentMark>();
  const handledRunIds = new Set<RunId>();
  const markedRunIds = new Set<RunId>();
  const inFlightRunIds = new Set<RunId>();

  const recordNotice = Effect.fn("UsageLimitFailoverWorker.recordNotice")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: OrchestrationV2DomainEvent["nodeId"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly title: string;
    readonly message: string;
    readonly existingItemIds: ReadonlySet<string>;
  }) {
    const itemId = ids.derive.runSignalTurnItem({
      runId: input.runId,
      signal: "usage-limit-failover",
    });
    if (input.existingItemIds.has(itemId)) return;
    const now = yield* DateTime.now;
    yield* eventSink
      .write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: input.threadId }),
            type: "turn-item.updated",
            threadId: input.threadId,
            runId: input.runId,
            ...(input.nodeId ? { nodeId: input.nodeId } : {}),
            providerInstanceId: input.providerInstanceId,
            occurredAt: now,
            payload: {
              id: itemId,
              threadId: input.threadId,
              runId: input.runId,
              nodeId: input.nodeId ?? null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: input.title,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: input.message,
            },
          },
        ],
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-failover.notice-failed", {
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }),
        ),
      );
  });

  const handleFailedRun = Effect.fn("UsageLimitFailoverWorker.handleFailedRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (handledRunIds.has(runId) || inFlightRunIds.has(runId)) return;
    inFlightRunIds.add(runId);
    yield* Effect.gen(function* () {
      const preferences = yield* settings.getSettings;
      const failover = preferences.usageLimitFailover;
      if (!failover.enabled || failover.pools.length === 0) return;

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const { thread, runs, turnItems, runtimeRequests } = projection;
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled" ||
        (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
        runtimeRequests.some((request) => request.status === "pending") ||
        runs.some(ThreadManagement.isActiveRun)
      ) {
        return;
      }

      const latest = latestExecutedRun(runs);
      if (latest === null || latest.id !== runId || latest.status !== "failed") return;
      if (
        // A subagent's continuation has to be recorded as its parent's follow-up, and an
        // abandoned one must stay stopped; limit recovery knows both, so it keeps these.
        thread.lineage.relationshipToParent === "subagent" ||
        runs.some(
          (candidate) =>
            candidate.manualContinuationOfRunId === runId ||
            candidate.usageLimitContinuationOfRunId === runId,
        ) ||
        // A Stop that reached the run, or that disarmed its recovery, is the user's decision.
        turnItems.some((item) => item.type === "run_interrupt_request" && item.runId === runId) ||
        (thread.limitRecovery?.runId === runId &&
          !thread.limitRecovery.autoResume &&
          thread.limitRecovery.requestId !== undefined)
      ) {
        remember(handledRunIds, runId);
        return;
      }

      const failure = latestRootProviderFailure(latest, turnItems);
      if (failure?.class !== "usage_limit") return;

      // Marked once a run: the sweep calls this again and must not push the cooldown out.
      if (!markedRunIds.has(runId)) {
        remember(markedRunIds, runId);
        const previous = spentInstances.get(latest.providerInstanceId);
        const parsedReset = failure.resetAt ? Date.parse(failure.resetAt) : Number.NaN;
        const reported =
          failure.resetAt && Number.isFinite(parsedReset) && parsedReset > nowMs
            ? failure.resetAt
            : null;
        const cooldownUntil = DateTime.formatIso(
          DateTime.addDuration(
            now,
            Duration.minutes(
              isSpentQuotaMessage(failure.message)
                ? SPENT_QUOTA_COOLDOWN_MINUTES
                : DEFAULT_SPENT_COOLDOWN_MINUTES,
            ),
          ),
        );
        const previousResetMs = previous?.resetAt ? Date.parse(previous.resetAt) : Number.NaN;
        spentInstances.set(latest.providerInstanceId, {
          // A failure with no reset never shortens a longer mark already known.
          until: reported ?? laterIso(previous?.until, cooldownUntil),
          // Only a reset the provider reported can become a wait target.
          resetAt:
            reported ??
            (previous?.resetAt && Number.isFinite(previousResetMs) && previousResetMs > nowMs
              ? previous.resetAt
              : null),
        });
      }

      const providers = yield* providerRegistry.getProviders;
      const decision = resolveUsageLimitFailover({
        pools: failover.pools,
        failedInstanceId: latest.providerInstanceId,
        failedSelection: latest.modelSelection,
        providers,
        now: nowMs,
        spentInstances,
        settings: preferences,
        projectId: thread.projectId,
      });

      const existingItemIds = new Set<string>(turnItems.map((item) => item.id));
      const fromLabel = instanceLabel(latest.providerInstanceId, providers);

      if (decision.kind === "switch") {
        const commandId = CommandId.make(`limit-failover:${threadId}:${runId}`);
        const messageId = MessageId.make(`limit-failover:${threadId}:${runId}`);
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          messageId,
          threadId,
          manualContinuationOfRunId: runId,
          modelSelection: decision.selection,
          text: "",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        });
        remember(handledRunIds, runId);
        // As when the user presses Resume: the messages they queued behind the limit go on.
        if (runs.some((run) => run.status === "queued" && run.queueHeld === true)) {
          yield* threads
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make(`limit-failover-queue:${threadId}:${runId}`),
              threadId,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-failover.queue-resume-failed", {
                  threadId,
                  runId,
                  cause,
                }),
              ),
            );
        }
        const toLabel = instanceLabel(decision.selection.instanceId, providers);
        yield* recordNotice({
          threadId,
          runId,
          nodeId: latest.rootNodeId ?? undefined,
          providerInstanceId: latest.providerInstanceId,
          title: "Switched account",
          message: `${fromLabel} hit its usage limit. Continuing on ${toLabel}.`,
          existingItemIds,
        });
        return;
      }

      if (decision.kind === "wait" && failover.waitForReset) {
        if (thread.limitRecovery?.runId === runId && thread.limitRecovery.autoResume) {
          remember(handledRunIds, runId);
          return;
        }
        const commandId = CommandId.make(`limit-failover-wait:${threadId}:${runId}`);
        yield* orchestrator.autoArmLimitRecovery({
          commandId,
          threadId,
          limitRecovery: {
            runId,
            resetAt: decision.resetAt,
            autoResume: true,
            snooze: false,
            modelSelection: decision.selection,
          },
        });
        remember(handledRunIds, runId);
        const toLabel = instanceLabel(decision.selection.instanceId, providers);
        yield* recordNotice({
          threadId,
          runId,
          nodeId: latest.rootNodeId ?? undefined,
          providerInstanceId: latest.providerInstanceId,
          title: "Account pool spent",
          message: `All failover accounts are spent. Scheduled to resume on ${toLabel} at ${decision.resetAt}.`,
          existingItemIds,
        });
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightRunIds.delete(runId);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.limit-failover.failed", {
          threadId,
          runId,
          cause,
        }),
      ),
    );
  });

  return { handleFailedRun, spentInstances };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const { handleFailedRun } = yield* makeFailoverHandler;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? handleFailedRun(event.threadId, event.payload.id)
          : Effect.void,
      ),
    );

    // The stream has no replay, so a failure that landed around a restart, or one whose
    // switch could not be dispatched, is picked up here. It also retries a thread left
    // failed because every account was spent with no reset to wait for.
    let lastSweepMs = Number.NEGATIVE_INFINITY;
    const sweep = Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (nowMs - lastSweepMs < FAILOVER_SWEEP_INTERVAL_MS) return;
      lastSweepMs = nowMs;
      const failover = (yield* settings.getSettings).usageLimitFailover;
      if (!failover.enabled || failover.pools.length === 0) return;
      const { threads } = yield* projections.getShellSnapshot();
      for (const thread of threads) {
        if (
          thread.status !== "failed" ||
          thread.lastErrorClass !== "usage_limit" ||
          thread.latestRunId === null ||
          thread.latestRunCompletedAt == null ||
          nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt) >
            FAILOVER_SWEEP_LOOKBACK_MS ||
          // An armed wait belongs to limit recovery.
          (thread.limitRecovery?.runId === thread.latestRunId && thread.limitRecovery.autoResume)
        ) {
          continue;
        }
        yield* handleFailedRun(thread.id, thread.latestRunId);
      }
    });
    yield* scheduler.register("usage-limit-failover", sweep);
  }),
);
