import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  isProviderNativeSubagentThread,
  resolveProjectProviderInstanceEnabled,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ThreadCompactInput,
  type ProviderInstanceId,
  type RunId,
  type ThreadCompactResult,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as ServerSettings from "../serverSettings.ts";
import { isActiveRun, matchesPendingAgentCompactionRun } from "./CommandPolicy.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { owedOutputRun } from "./contextBoundary.ts";
import type { OrchestratorV2Shape } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { delegatedTaskRuns } from "./RestartBackgroundNote.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export type StateCommand = Extract<
  OrchestrationV2ServerCommand,
  { type: "thread.agent-compaction.set" }
> & {
  readonly lockedThread?: OrchestrationV2AppThread;
};
type Pending = NonNullable<OrchestrationV2AppThread["pendingAgentCompaction"]>;

const requestKey = (pending: Pick<Pending, "ownerRunId" | "requestId">) =>
  pending.requestId ?? pending.ownerRunId;

const nextRequestId = Effect.all(
  Array.from({ length: 16 }, () => Random.nextIntBetween(0, 256, { halfOpen: true })),
).pipe(Effect.map((bytes) => bytes.map((b) => b.toString(16).padStart(2, "0")).join("")));

type StartupRecovery = { initial?: Pending };

type Prompt = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "scheduledTaskId" | "notification" | "delegatedCompletion" | "idleCompaction"
>;

export function isHumanPrompt(message: Prompt) {
  return (
    message.createdBy === "user" &&
    !message.scheduledTaskId &&
    !message.notification &&
    !message.delegatedCompletion &&
    !message.idleCompaction
  );
}

export const metadata = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  pendingAgentCompaction?: Pending,
  agentCompactionContinuations?: number,
) {
  const updatedAt = yield* DateTime.now;
  return {
    type: "thread.metadata-updated" as const,
    threadId: thread.id,
    occurredAt: updatedAt,
    payload: { ...thread, updatedAt, pendingAgentCompaction, agentCompactionContinuations },
  };
});

export function resetForHuman(
  thread: OrchestrationV2AppThread,
  message: Prompt &
    Pick<
      Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
      | "restartContinuationOfRunId"
      | "manualContinuationOfRunId"
      | "usageLimitContinuationOfRunId"
      | "steerFollowUpOfRunId"
    >,
) {
  return (
    (thread.pendingAgentCompaction !== undefined ||
      thread.agentCompactionContinuations !== undefined) &&
    isHumanPrompt(message) &&
    !message.restartContinuationOfRunId &&
    !message.manualContinuationOfRunId &&
    !message.usageLimitContinuationOfRunId &&
    !message.steerFollowUpOfRunId
  );
}

export function originalTask(thread: OrchestrationV2AppThread) {
  return thread.lineage.relationshipToParent === "subagent" && thread.forkedFrom?.type === "node"
    ? thread.forkedFrom.nodeId
    : undefined;
}

export function pendingContinuationOwner(thread: OrchestrationV2AppThread, taskId?: NodeId) {
  const pending = thread.pendingAgentCompaction;
  if (!pending?.continuationPrompt || (pending.stage === "compacting" && pending.continuationRunId))
    return undefined;
  return taskId === undefined || (pending.delegatedTaskId ?? originalTask(thread)) === taskId
    ? pending.ownerRunId
    : undefined;
}

export function compactionMessage(command: StateCommand, pending: Pending) {
  return {
    type: "message.dispatch",
    threadId: command.threadId,
    commandId: command.commandId,
    messageId: MessageId.make(command.commandId),
    text: command.phase === "compact" ? IDLE_COMPACTION_TEXT : pending.continuationPrompt!,
    attachments: [],
    createdBy: "agent",
    creationSource: "mcp",
    modelSelection: pending.modelSelection,
    dispatchMode: {
      type: command.phase === "compact" ? "start_immediately" : "queue_after_active",
    },
  } as const;
}

const available = (
  thread: OrchestrationV2AppThread,
  modelSelection: OrchestrationV2Run["modelSelection"],
  now: DateTime.Utc,
) =>
  modelSelectionsEqual(thread.modelSelection, modelSelection) &&
  (thread.handoff === undefined || thread.handoff.state === "failed") &&
  !thread.archivedAt &&
  !thread.deletedAt &&
  thread.settledOverride !== "settled" &&
  (!thread.snoozedUntil || !DateTime.isGreaterThan(thread.snoozedUntil, now));
const enabled = (
  settings: ServerSettings.ServerSettingsService["Service"],
  thread: OrchestrationV2AppThread,
) =>
  settings.getSettings.pipe(
    Effect.map((value) =>
      resolveProjectProviderInstanceEnabled(value, thread.projectId, thread.providerInstanceId),
    ),
  );

type PhaseRecords = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerThreads">;
const hasQueuedHumanPrompt = Effect.fnUntraced(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runs: PhaseRecords["runs"],
) {
  const queued = yield* store.getMessagesById(
    threadId,
    runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  return [...queued.values()].some(isHumanPrompt);
});

const hasUnreadHumanSteer = Effect.fnUntraced(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) {
  const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["user_message"],
    turnItemStatuses: ["pending"],
  });
  const messageIds = turnItems.flatMap((item) =>
    item.type === "user_message" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
      ? [item.messageId]
      : [],
  );
  if (messageIds.length === 0) return false;
  const { messages } = yield* store.getThreadRecords(threadId, ["messages"], { messageIds });
  return messages.some(isHumanPrompt);
});

const effectiveDelegatedTaskId = Effect.fnUntraced(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread,
  owner: OrchestrationV2Run,
) {
  if (owner.delegatedTaskId !== undefined) return owner.delegatedTaskId;
  const original = originalTask(thread);
  if (original === undefined) return undefined;
  const records = yield* store.getThreadRecords(thread.id, ["runs", "messages"], {
    messageRoles: ["user"],
    delegatedTaskMessagesOnly: true,
  });
  const taggedTaskIds = [
    ...new Set(
      records.runs
        .toSorted((a, b) => b.ordinal - a.ordinal)
        .flatMap((run) =>
          run.delegatedTaskId !== undefined && run.delegatedTaskId !== original
            ? [run.delegatedTaskId]
            : [],
        ),
    ),
  ];
  if (taggedTaskIds.length === 0) return undefined;
  const chain = new Set<RunId>();
  let cursor: OrchestrationV2Run | undefined = owner;
  while (cursor !== undefined && !chain.has(cursor.id)) {
    chain.add(cursor.id);
    const nextId: RunId | undefined = cursor.restartContinuationOfRunId;
    cursor = nextId === undefined ? undefined : records.runs.find((run) => run.id === nextId);
  }
  return taggedTaskIds.find((taskId) =>
    delegatedTaskRuns(records, taskId).some((run) => chain.has(run.id)),
  );
});

const phaseTarget = (pending: Pending) =>
  pending.stage === "compacting"
    ? (pending.continuationRunId ?? pending.compactionRunId)
    : pending.ownerRunId;

const canAdvance = Effect.fn("AgentCompaction.canAdvance")(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  settings: ServerSettings.ServerSettingsService["Service"],
  { thread, runs, providerThreads }: PhaseRecords,
  pending: Pending,
  target: OrchestrationV2Run,
  phaseRun?: OrchestrationV2Run,
) {
  const provider = providerThreads.find((row) => row.id === pending.providerThreadId);
  if (
    !available(thread, pending.modelSelection, yield* DateTime.now) ||
    !provider ||
    thread.activeProviderThreadId !== provider.id ||
    provider.providerInstanceId !== pending.providerInstanceId ||
    thread.providerInstanceId !== pending.providerInstanceId ||
    !(yield* enabled(settings, thread)) ||
    runs.some(
      (r) =>
        r.id !== phaseRun?.id &&
        (isActiveRun(r) || (r.startedAt !== null && runRanAfter(r, target))),
    )
  )
    return false;
  const owner =
    pending.ownerRunId === target.id
      ? target
      : (runs.find((r) => r.id === pending.ownerRunId) ??
        (yield* store.getRun(thread.id, pending.ownerRunId)));
  if (
    !owner ||
    owner.status !== "completed" ||
    owner.providerThreadId !== provider.id ||
    owner.providerInstanceId !== pending.providerInstanceId ||
    target.providerThreadId !== provider.id ||
    target.providerInstanceId !== pending.providerInstanceId ||
    (target.status !== "completed" &&
      !(
        target.agentCompactionPhase === "compact" &&
        target.status === "failed" &&
        pending.continuationPrompt
      ))
  )
    return false;
  return (
    !(yield* hasQueuedHumanPrompt(store, thread.id, runs)) &&
    !(yield* hasUnreadHumanSteer(store, thread.id)) &&
    !(yield* store.hasActiveSubagent(thread.id, owner.id, provider.id, target.id)) &&
    !(yield* restartStopRequested(store.getThreadRecords, thread, owner)) &&
    (target.id === owner.id || !(yield* store.hasRunInterruptRequest(thread.id, target.id)))
  );
});

export const canStartPhase = Effect.fn("AgentCompaction.canStartPhase")(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  settings: ServerSettings.ServerSettingsService["Service"],
  records: PhaseRecords,
  run: OrchestrationV2Run,
) {
  const pending = records.thread.pendingAgentCompaction;
  if (pending?.stage !== "compacting" || !matchesPendingAgentCompactionRun(records.thread, run))
    return false;
  const targetId =
    run.agentCompactionPhase === "continue" ? pending.compactionRunId : pending.ownerRunId;
  const target =
    records.runs.find((r) => r.id === targetId) ??
    (yield* store.getRun(records.thread.id, targetId));
  return !!target && (yield* canAdvance(store, settings, records, pending, target, run));
});
export const retryBackoff = Schedule.exponential("100 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const retrySchedule = retryBackoff.pipe(Schedule.upTo({ times: 5 }));

export const make = Effect.fn("AgentCompaction.make")(function* (
  commit: OrchestratorV2Shape["dispatch"],
  awaitsCapture: (run: OrchestrationV2Run) => Effect.Effect<boolean>,
  waitForCapture: (id: ThreadId, run: OrchestrationV2Run) => Effect.Effect<void>,
  settled: (id: ThreadId) => Effect.Effect<void>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // A request key identifies a request committed by this service, even if a startup scan retries later.
  const tracked = new Map<ThreadId, string | undefined>();
  const retries = yield* FiberSet.make();
  const scanKey = Symbol("startup scan");
  const rerunRequested = new Map<ThreadId | typeof scanKey, Effect.Effect<void> | undefined>();
  const transition = (
    lockedThread: OrchestrationV2AppThread,
    target: Pick<Pending, "ownerRunId" | "requestId">,
    action: "request" | "drop" | "compact" | "continue" | "finish",
    pending?: Pending,
  ) =>
    commit({
      type: "thread.agent-compaction.set",
      threadId: lockedThread.id,
      lockedThread,
      ownerRunId: target.ownerRunId,
      commandId: CommandId.make(`agent-compact:${requestKey(target)}:${action}`),
      pending,
      phase: action === "compact" || action === "continue" ? action : undefined,
    });

  const requestCompaction = Effect.fn("AgentCompaction.request")(
    function* (
      caller: { threadId: ThreadId; providerInstanceId: ProviderInstanceId },
      input: ThreadCompactInput,
    ) {
      const { thread, runs, providerThreads } = yield* store.getThreadRecords(
        caller.threadId,
        ["runs", "providerThreads"],
        { runStatuses: ["running", "queued"] },
      );
      const target = providerThreads.find((t) => t.id === thread.activeProviderThreadId);
      const owner = runs.find(
        (r) =>
          r.status === "running" &&
          r.providerThreadId === target?.id &&
          r.providerInstanceId === caller.providerInstanceId,
      );
      const mode = input.continuationPrompt ? "continue" : "end_of_turn";
      const blocked = (
        blockedReason: Extract<ThreadCompactResult, { accepted: false }>["blockedReason"],
      ): ThreadCompactResult => ({ accepted: false, mode, blockedReason });
      if (isProviderNativeSubagentThread(thread)) return blocked("native_subagent");
      if (
        !target ||
        !owner ||
        thread.providerInstanceId !== caller.providerInstanceId ||
        target.providerInstanceId !== caller.providerInstanceId ||
        !available(thread, owner.modelSelection, yield* DateTime.now) ||
        !(yield* enabled(settings, thread)) ||
        (yield* restartStopRequested(store.getThreadRecords, thread, owner))
      )
        return blocked("no_active_run");
      if (
        input.continuationPrompt &&
        isSlashCommandMessage({ role: "user", text: input.continuationPrompt })
      )
        return blocked("slash_command_continuation");
      if (yield* hasQueuedHumanPrompt(store, thread.id, runs))
        return blocked("human_message_queued");
      if (
        (owner.outputSchema !== undefined && owner.output === undefined) ||
        (owner.outputSchema === undefined &&
          (yield* owedOutputRun((yield* store.getThreadRecords(thread.id, ["runs"])).runs, () =>
            store.getThreadRecords(thread.id, ["runs", "turnItems"]),
          )) !== undefined)
      )
        return blocked("pending_structured_output");
      const session =
        target.providerSessionId &&
        Option.getOrUndefined(yield* sessions.get(target.providerSessionId));
      if (
        !session?.compactThread ||
        (session.canCompactThread && !(yield* session.canCompactThread(target)))
      )
        return blocked("compaction_unsupported");
      if ((yield* store.getRun(thread.id, owner.id))?.status !== "running")
        return blocked("no_active_run");
      if (yield* store.hasActiveSubagent(thread.id, owner.id, target.id))
        return blocked("active_subagent");
      const pending = thread.pendingAgentCompaction;
      const instruction = "End this turn now. T3 will compact the thread after your checkpoint.";
      if (pending?.ownerRunId === owner.id)
        return {
          accepted: true,
          mode: pending.continuationPrompt ? "continue" : "end_of_turn",
          alreadyPending: true,
          instruction,
        } as const;
      if (pending && !(pending.stage === "compacting" && pending.continuationRunId === owner.id))
        return blocked("compaction_in_progress");
      if (input.continuationPrompt && (thread.agentCompactionContinuations ?? 0) >= 2)
        return blocked("continuation_limit");
      const delegatedTaskId = yield* effectiveDelegatedTaskId(store, thread, owner);
      const nextPending: Pending = {
        ...input,
        requestId: yield* nextRequestId,
        ownerRunId: owner.id,
        delegatedTaskId,
        stage: "awaiting_owner_end",
        providerThreadId: target.id,
        providerInstanceId: owner.providerInstanceId,
        modelSelection: owner.modelSelection,
      };
      const receipt = yield* transition(thread, nextPending, "request", nextPending).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (!result.replayed) tracked.set(thread.id, requestKey(nextPending));
          }),
        ),
        Effect.catchTags({ OrchestratorCommandRejectedError: () => Effect.undefined }),
        Effect.uninterruptible,
      );
      if (!receipt) return blocked("no_active_run");
      if (receipt.replayed) return blocked("request_superseded");
      const usage = target.contextUsage;
      return {
        accepted: true,
        mode,
        instruction,
        ...(usage && {
          usedTokens: usage.usedTokens,
          maxTokens: usage.maxTokens,
          fillPercent: usage.maxTokens && Math.round((100 * usage.usedTokens) / usage.maxTokens),
        }),
      } as const;
    },
    (effect, { threadId }) =>
      locks.withLock(
        threadId,
        Effect.suspend(() => {
          const alreadyTracked = tracked.has(threadId);
          if (!alreadyTracked) tracked.set(threadId, undefined);
          return effect.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (
                  !alreadyTracked &&
                  tracked.get(threadId) === undefined &&
                  (exit._tag === "Failure" || !exit.value.accepted)
                )
                  tracked.delete(threadId);
              }),
            ),
          );
        }),
      ),
  );

  type PhaseSnapshot = {
    value?: {
      readonly requestKey: string;
      readonly ownerRunId: RunId;
      readonly stage: Pending["stage"];
      readonly targetId: RunId;
    };
  };
  const advance = Effect.fn("AgentCompaction.advance")(function* (
    id: ThreadId,
    ended?: RunId,
    recovery?: StartupRecovery,
    phaseSnapshot?: PhaseSnapshot,
  ) {
    if (!tracked.has(id)) tracked.set(id, undefined);
    const { thread, runs, providerThreads } = yield* store.getThreadRecords(
      id,
      ["runs", "providerThreads"],
      {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
      },
    );
    const pending = thread.pendingAgentCompaction;
    if (!pending) {
      tracked.delete(id);
      return;
    }
    const key = requestKey(pending);
    const continuing = pending.stage === "compacting" && pending.continuationRunId;
    const targetId = phaseTarget(pending);
    if (phaseSnapshot) {
      phaseSnapshot.value = {
        requestKey: key,
        ownerRunId: pending.ownerRunId,
        stage: pending.stage,
        targetId,
      };
    }
    if (ended && ended !== targetId) return;
    const read = (runId: RunId) => {
      const cached = runs.find((r) => r.id === runId);
      return cached ? Effect.succeed(cached) : store.getRun(id, runId);
    };
    const initial = recovery && (recovery.initial ??= pending);
    const target = yield* read(targetId);
    if (
      initial &&
      requestKey(initial) === key &&
      initial.ownerRunId === pending.ownerRunId &&
      initial.stage === pending.stage &&
      phaseTarget(initial) === targetId &&
      tracked.get(id) !== key &&
      !resolveProjectSettings(yield* settings.getSettings, thread.projectId).settings
        .continueThreadsAfterServerUpdate
    ) {
      yield* transition(thread, pending, "drop");
      tracked.delete(id);
      return;
    }
    if (target && (target.status === "queued" || isActiveRun(target))) return;
    if (target && (yield* awaitsCapture(target))) {
      yield* waitForCapture(id, target);
      return;
    }
    const action = continuing
      ? !target || target.status === "cancelled"
        ? "drop"
        : "finish"
      : !target ||
          !(yield* canAdvance(store, settings, { thread, runs, providerThreads }, pending, target))
        ? "drop"
        : pending.stage === "awaiting_owner_end"
          ? "compact"
          : pending.continuationPrompt
            ? "continue"
            : "finish";
    const drop = () =>
      transition(thread, pending, "drop").pipe(
        Effect.map(() => {
          tracked.delete(id);
        }),
      );
    yield* transition(thread, pending, action).pipe(
      Effect.catchTags({
        OrchestratorCommandRejectedError: drop,
        OrchestratorCommandPreviouslyRejectedError: drop,
        OrchestratorThreadAboveModeLimitError: drop,
        OrchestratorRuntimeModeAboveCeilingError: drop,
        OrchestratorSubagentThreadReadOnlyError: drop,
        OrchestratorThreadMovedError: drop,
        OrchestratorProviderSelectionBusyError: drop,
      }),
    );
    if (action === "drop" || action === "finish") tracked.delete(id);
  });
  const advanceLocked = (
    id: ThreadId,
    run?: RunId,
    recovery?: StartupRecovery,
    phaseSnapshot?: PhaseSnapshot,
  ) =>
    locks.withLock(id, advance(id, run, recovery, phaseSnapshot)).pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () =>
          Effect.sync(() => {
            tracked.delete(id);
          }),
      }),
    );
  const withRetry = <E>(
    key: ThreadId | typeof scanKey,
    attempt: Effect.Effect<void, E>,
    retry: Effect.Effect<void, E>,
    exhausted: Effect.Effect<void> = Effect.void,
  ) =>
    attempt.pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Retrying pending agent compaction", {
            key: String(key),
            cause,
          });
          const next = retry.pipe(
            Effect.retry(retrySchedule),
            Effect.delay("100 millis"),
            Effect.catch((cause) =>
              Effect.logWarning("Agent compaction retries exhausted", {
                key: String(key),
                cause,
              }).pipe(Effect.andThen(exhausted)),
            ),
          );
          const context = yield* Effect.context<never>();
          if (rerunRequested.has(key)) {
            rerunRequested.set(key, Effect.provideContext(next, context));
            return;
          }
          rerunRequested.set(key, undefined);
          yield* Effect.gen(function* () {
            let current: Effect.Effect<void> | undefined = next;
            do {
              yield* current;
              current = rerunRequested.get(key);
              if (current) rerunRequested.set(key, undefined);
            } while (current);
            rerunRequested.delete(key);
          }).pipe(
            Effect.onError(() => Effect.sync(() => rerunRequested.delete(key))),
            FiberSet.run(retries),
          );
        }).pipe(Effect.uninterruptible),
      ),
    );
  const dropExhausted = (id: ThreadId, key: string | undefined, phaseSnapshot: PhaseSnapshot) =>
    locks
      .withLock(
        id,
        Effect.gen(function* () {
          // A new live request or a queued retry has its own chance to advance.
          if (tracked.get(id) !== key || rerunRequested.get(id)) return false;
          if (!tracked.has(id)) tracked.set(id, undefined);
          const thread = yield* store.getThread(id);
          const pending = thread.pendingAgentCompaction;
          if (!pending) {
            tracked.delete(id);
            return false;
          }
          const expected = phaseSnapshot.value;
          if (expected) {
            if (
              requestKey(pending) !== expected.requestKey ||
              pending.ownerRunId !== expected.ownerRunId ||
              pending.stage !== expected.stage ||
              phaseTarget(pending) !== expected.targetId
            ) {
              return false;
            }
          } else if (key !== undefined && requestKey(pending) !== key) {
            return false;
          }
          const target = yield* store.getRun(id, phaseTarget(pending));
          if (target && (target.status === "queued" || isActiveRun(target))) return false;
          yield* Effect.logWarning("Dropping exhausted agent compaction", {
            threadId: id,
            ownerRunId: pending.ownerRunId,
            stage: pending.stage,
          });
          yield* transition(thread, pending, "drop");
          tracked.delete(id);
          return true;
        }),
      )
      .pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () =>
            Effect.sync(() => {
              tracked.delete(id);
              return false;
            }),
        }),
        Effect.retry(retrySchedule),
        Effect.flatMap((dropped) => (dropped ? settled(id) : Effect.void)),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to drop exhausted agent compaction after retries", {
            threadId: id,
            cause,
          }),
        ),
      );
  const afterRun = (id: ThreadId, run?: RunId, recovery?: StartupRecovery) => {
    const phaseSnapshot: PhaseSnapshot = {};
    return withRetry(
      id,
      advanceLocked(id, run, recovery, phaseSnapshot),
      advanceLocked(id, undefined, recovery, phaseSnapshot).pipe(Effect.andThen(settled(id))),
      dropExhausted(id, tracked.get(id), phaseSnapshot),
    );
  };
  let startupScanPending = true;
  let reconcileScheduled = false;
  const scan = Effect.fnUntraced(function* (retry: boolean) {
    const ids = yield* store.getRecoveryThreadIds("agent-compactions");
    startupScanPending = false;
    for (const id of ids) {
      if (!tracked.has(id)) tracked.set(id, undefined);
    }
    for (const id of ids) {
      yield* afterRun(id, undefined, {});
      if (retry) yield* settled(id);
    }
  });
  const scheduleReconcile: Effect.Effect<void> = Effect.suspend(() => {
    if (!startupScanPending || reconcileScheduled) return Effect.void;
    reconcileScheduled = true;
    return Effect.sleep("30 seconds").pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reconcileScheduled = false;
        }),
      ),
      Effect.andThen(reconcileStartup),
      FiberSet.run(retries),
      Effect.asVoid,
    );
  });
  const reconcileStartup: Effect.Effect<void> = Effect.suspend(() =>
    startupScanPending
      ? withRetry(scanKey, scan(true), scan(true), scheduleReconcile)
      : Effect.void,
  );
  const recover = withRetry(scanKey, scan(false), scan(true), scheduleReconcile);
  return {
    requestCompaction,
    afterRun: (id: ThreadId, run: RunId) => {
      if (!startupScanPending && !tracked.has(id)) return Effect.void;
      return Effect.gen(function* () {
        if (startupScanPending && !rerunRequested.has(scanKey)) {
          yield* reconcileStartup;
        }
        if (tracked.has(id)) {
          yield* afterRun(id, run);
        }
      });
    },
    recover,
  };
});
