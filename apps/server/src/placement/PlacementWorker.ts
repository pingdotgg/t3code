import {
  CommandId,
  EventId,
  MessageId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  type OrchestrationV2ThreadShell,
  PLACEMENT_COMPACTION_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts/orchestrationV2";
import {
  isPlacementProfileEntry,
  PLACEMENT_MINIMUM_FAILURE_CODE,
} from "@t3tools/contracts/placement";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsData } from "@t3tools/contracts/settings";
import {
  isPlacementSession,
  type PlacementReading,
  placementAcceptsNewWork,
  placementAccountKey,
  placementBankedReset,
  PLACEMENT_SESSION_MS,
  placementEntryKey,
  type PlacementExpiringReset,
  placementExpiringResets,
  placementMoveTarget,
  placementOnlySessionSpent,
  placementProfileOfTags,
  placementReading,
  placementSelectionOutOfUsage,
  placementSession,
  placementWaitsForReset,
  sameEntry,
} from "@t3tools/shared/placement";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { isUsageSpent } from "@t3tools/shared/usageLimits";
import { MODEL_NOT_FOUND_FAILURE_CODE } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { DELEGATE_LAUNCH_HELD_CODE } from "../orchestration-v2/DelegateLaunches.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import { limitRecoveryCommand } from "../orchestration-v2/usageLimitRecovery.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  type DelegateRestartOutcome,
  evaluateDelegateRestart,
  isRestartableDelegate,
  RESTART_MAX_AGE_MS,
  type RestartRecord,
} from "./delegateRestart.ts";
import {
  decideProfile,
  dueBankedReset,
  holdsReleasableLimit,
  type PlacementBook,
  PlacementBookRef,
  placementWindow,
  type PlacementWindow,
  peerWindowStarts,
  placementCooldownKey,
  placementLimitedUntil,
  placementRefilledSince,
  recordPlacementLimit,
  recordPlacementRefill,
  recordSessionSample,
  recordUnroutableEntry,
  recordWeeklySample,
  recordWindowStart,
  releaseDelegateFailure,
  startsWindow,
} from "./PlacementBook.ts";
import { PlacementPeers } from "./PlacementPeerCooldowns.ts";
import {
  placementHandoverCompactionMessageId,
  placementHeldMoveMessageId,
  placementMoveMessageId,
  placementRestartMessageId,
} from "./placementMessages.ts";

const SWEEP_EVERY_MS = 30_000;
const encodeSettingsFingerprint = (value: unknown) => JSON.stringify(value);
/** A usage-limit failure this recent is moved; older ones are left to limit recovery. */
const LIMIT_FAILURE_WINDOW_MS = 10 * 60_000;
const MAX_CAPACITY_WAIT_MS = 5 * 60 * 60_000;
/** How long a spent account's threads stay for its banked reset, until its usage shows the refill. */
const BANKED_RESET_HOLD_MS = 90_000;
/** After such a wait ended without a reset, before a spent reading starts another. */
const BANKED_RESET_RECHECK_MS = 2 * 60_000;
/** The same once a reset was used, and for a refusal that no reading confirmed. */
const BANKED_RESET_RETRY_MS = 10 * 60_000;

/** How long before it expires a banked reset is used, whatever usage is left. */
const BANKED_RESET_EXPIRY_LEAD_MS = 30_000;
/** Before one the provider did not answer for is tried again. */
const EXPIRING_RESET_RETRY_MS = 10_000;

/** Before the next try to start a session window that did not start. */
const SESSION_START_RETRY_MS = 15 * 60_000;

/** The models the profiles may place work on. */
const enabledSelections = (settings: ServerSettingsData): ReadonlyArray<ModelSelection> =>
  Object.values(settings.placementProfiles).flatMap((profile) =>
    profile.entries.flatMap((entry) =>
      !isPlacementProfileEntry(entry) && entry.enabled ? [entry.selection] : [],
    ),
  );

const sameResetAccount = (a: ProviderConsumeResetCreditInput, b: ProviderConsumeResetCreditInput) =>
  "sourceId" in a
    ? "sourceId" in b && a.sourceId === b.sourceId && a.accountId === b.accountId
    : !("sourceId" in b) && a.instanceId === b.instanceId;

/** Whether a credit banked at `was` has been used since, whatever the usage says yet. */
const creditUsed = (was: ServerProviderResetCredits, now: ServerProviderResetCredits) =>
  now.availableCount < was.availableCount ||
  (now.options === undefined && now.nextCreditId !== was.nextCreditId);

/** Whether usage dropped since and nothing is spent any more; another window's own reset is no refill. */
const showsRefill = (before: PlacementReading | null, now: PlacementReading | null) =>
  before !== null &&
  now !== null &&
  !now.windows.some((window) => isUsageSpent(window.usedPercent)) &&
  before.windows.some((window) =>
    now.windows.some(
      (current) => current.id === window.id && current.usedPercent + 0.5 < window.usedPercent,
    ),
  );

/** The limit-recovery choice for this failed run's reset, if one was made. */
const recoveryOf = (thread: OrchestrationV2ThreadShell) => {
  const recovery = thread.limitRecovery;
  return recovery != null &&
    recovery.runId === thread.latestRunId &&
    recovery.resetAt === thread.usageLimitResetAt
    ? recovery
    : null;
};

/** The thread without the snooze limit recovery gave it for a reset it no longer waits for. */
const withoutRecoverySnooze = (thread: OrchestrationV2ThreadShell) =>
  recoveryOf(thread)?.snooze ? { ...thread, snoozedUntil: null } : thread;

/** Armed by a recovery sweep (`limitRecoveryCommand`), not by a person or Stop. */
const sweepArmed = (recovery: { readonly requestId?: string | undefined }) =>
  recovery.requestId?.startsWith("limit-arm:") === true;

/** A same-account restart is limit recovery's to make: it resumes the run, or a person chose not to. */
const recoveryOwnsResume = (thread: OrchestrationV2ThreadShell) => {
  const recovery = recoveryOf(thread);
  return recovery !== null && (recovery.autoResume || !sweepArmed(recovery));
};

/** Before the reset a run waits for, only a person's choice keeps it from resuming. */
const resumesEarly = (thread: OrchestrationV2ThreadShell, nowMs: number) => {
  const recovery = recoveryOf(thread);
  if (thread.latestRunStopRequested === true) return false;
  if (recovery === null) return true;
  return recovery.autoResume ? Date.parse(recovery.resetAt) > nowMs : sweepArmed(recovery);
};

/** Its launch was held for an earlier refusal, so its provider never saw it. */
const heldLaunch = (thread: OrchestrationV2ThreadShell) =>
  thread.status === "failed" && thread.lastErrorCode === DELEGATE_LAUNCH_HELD_CODE;

/** Placement refused this run: its account was at the minimum its rule keeps. */
const stoppedAtMinimum = (thread: OrchestrationV2ThreadShell) =>
  thread.status === "failed" && thread.lastErrorCode === PLACEMENT_MINIMUM_FAILURE_CODE;

const failedAtOf = (thread: OrchestrationV2ThreadShell) =>
  DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);

interface Move {
  readonly runId: RunId;
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly reason: string;
  readonly at: string;
  /** The account is at its minimum and no other takes the thread: it compacts and waits there. */
  readonly pauses?: boolean;
}

/** A move carried by the thread's queue: `/compact` on `from`, then the continuation on `to`. */
interface QueuedMove extends Move {
  readonly compactMessageId: MessageId | null;
  readonly continueMessageId: MessageId;
}

const label = (selection: ModelSelection) => selection.model;

export function shortAccountLabel(selection: ModelSelection) {
  const slash = selection.model.indexOf("/");
  return slash > 0 ? selection.model.slice(0, slash) : selection.model;
}

/** A move onto the account the thread is on: compact there and keep going, before a limit the account runs into on purpose. */
const inPlace = (move: { readonly from: ModelSelection; readonly to: ModelSelection }) =>
  sameEntry(move.from, move.to);

export function continuationText(
  from: ModelSelection,
  to: ModelSelection,
  reason: string,
  kind: "move" | "pause" = "move",
) {
  if (kind === "pause") {
    return `Continue where you left off. Placement paused this thread on ${label(to)}: ${reason.replace(/\.$/, "")}. Your earlier progress is above; check what the last step finished before you repeat it.`;
  }
  if (inPlace({ from, to })) {
    return `Continue where you left off. Placement compacted this thread on ${label(to)}: ${reason.replace(/\.$/, "")}. Your earlier progress is above; check what the last step finished before you repeat it.`;
  }
  return `Continue where you left off. Your work moved from ${label(from)} to ${label(to)}: ${reason.replace(/\.$/, "")}. Your earlier progress is above; check what the last step finished before you repeat it.`;
}

export function parentNoticeText(
  child: ThreadId,
  from: ModelSelection,
  to: ModelSelection,
  reason: string,
) {
  return `Placement moved delegated thread ${child} from ${label(from)} to ${label(to)} (${reason.replace(/\.$/, "")}). It continues on its own with its context handed over; no action is needed. Its result arrives as usual.`;
}

const isUnroutable = (thread: OrchestrationV2ThreadShell) =>
  thread.status === "failed" && thread.lastErrorCode === MODEL_NOT_FOUND_FAILURE_CODE;

/** A failed run placement continues elsewhere: its account ran out of usage or could not route its model. */
const failedOnItsAccount = (thread: OrchestrationV2ThreadShell) =>
  (thread.status === "failed" && thread.lastErrorClass === "usage_limit") || isUnroutable(thread);

// The shell's status is its newest unheld run's: a message queued behind the active run takes it
// over while that run still works. The active run's own status says whether it is live.
const isLive = (thread: OrchestrationV2ThreadShell) => {
  const status = thread.activityRunStatus ?? thread.status;
  return (
    thread.activeRunId !== null &&
    (status === "running" || status === "starting" || status === "waiting")
  );
};

function profileThreadFingerprint(threads: ReadonlyArray<OrchestrationV2ThreadShell>): string {
  const parts: string[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const profileId = placementProfileOfTags(thread.tags);
    if (profileId === null) continue;
    const { instanceId, model } = thread.modelSelection;
    const delegateState = isRestartableDelegate(thread)
      ? `:d:${thread.status}:${thread.latestRunId ?? ""}:${thread.latestRunStopRequested === true ? "1" : "0"}:${thread.pendingRuntimeRequest === null ? "0" : "1"}:${thread.pendingGuestMessageCount ?? 0}:${thread.hasActionableProposedPlan === true ? "1" : "0"}:${thread.settledOverride ?? ""}:${thread.snoozedUntil == null ? "" : DateTime.toEpochMillis(thread.snoozedUntil)}:${thread.pendingBackgroundTasks?.length ?? 0}:${thread.lastErrorClass ?? ""}:${thread.usageLimitResetAt ?? ""}`
      : "";
    parts.push(
      `${thread.id}:${profileId}:${isLive(thread) ? "1" : "0"}:${instanceId}/${model}${delegateState}`,
    );
  }
  return parts.join("|");
}

export interface PlacementWorkerOptions {
  readonly nowMs?: (() => number) | undefined;
}

export const makePlacementWorker = Effect.fn("PlacementWorker.make")(function* (
  options?: PlacementWorkerOptions,
) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const usageSources = yield* UsageLimitSources.UsageLimitSources;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const book: PlacementBook = yield* PlacementBookRef;
  const peers = yield* PlacementPeers;
  const queuedMoves = new Map<ThreadId, QueuedMove>();
  const lock = yield* Semaphore.make(1);
  const handledFailures = new Set<string>();
  /** Automatic restarts per delegate, oldest first; in memory, so a server restart starts over. */
  const restartHistory = new Map<ThreadId, RestartRecord[]>();
  let lastSweepMs = 0;
  let lastProfileFingerprint = "";
  let lastReadingRequestMs = -Infinity;
  const scope = yield* Effect.scope;
  const currentTime = Effect.map(DateTime.now, (now) =>
    options?.nowMs ? options.nowMs() : DateTime.toEpochMillis(now),
  );

  const recordMoveNotice = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    move: {
      readonly kind?: "move" | "restart" | "gave_up" | "pause" | "resume" | undefined;
      readonly runId: RunId | null;
      readonly from: ModelSelection;
      readonly to: ModelSelection;
      readonly reason: string;
      readonly at: string;
    },
  ) {
    if (Option.isNone(eventSink)) return;
    const now = DateTime.makeUnsafe(move.at);
    const key = `${thread.id}:${move.runId ?? "idle"}:${move.at}`;
    const title =
      move.kind === "gave_up"
        ? `Stopped restarting on ${shortAccountLabel(move.from)}`
        : move.kind === "pause" || move.kind === "resume"
          ? `${move.kind === "pause" ? "Paused" : "Continued"} on ${shortAccountLabel(move.to)}`
          : move.kind === "restart"
            ? inPlace(move)
              ? `Restarted on ${shortAccountLabel(move.to)}`
              : `Restarted ${shortAccountLabel(move.from)} → ${shortAccountLabel(move.to)}`
            : inPlace(move)
              ? `Compacted on ${shortAccountLabel(move.to)}`
              : `${shortAccountLabel(move.from)} → ${shortAccountLabel(move.to)}`;
    yield* eventSink.value
      .write({
        events: [
          {
            id: EventId.make(`event:placement-move-notice:${key}`),
            type: "turn-item.updated",
            threadId: thread.id,
            ...(move.runId === null ? {} : { runId: move.runId }),
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:placement-move-notice:${key}`),
              threadId: thread.id,
              runId: move.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: move.reason,
            },
          },
        ],
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("placement.move-notice-failed", { threadId: thread.id, cause }),
        ),
      );
  });

  // Limit recovery owns the wait: it resumes at the reset, shows the wait, and Stop disarms it.
  const waitForReset = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    settings: ServerSettingsData,
    nowMs: number,
  ) {
    const recovery = recoveryOf(thread);
    const command = limitRecoveryCommand(
      { ...thread, limitRecovery: null },
      true,
      nowMs,
      settings.snoozeLimitedThreads,
    );
    if (command?.type !== "thread.metadata.update" || command.limitRecovery == null) return;
    const { commandId, limitRecovery } = command;
    const armed = Effect.gen(function* () {
      if (recovery === null) {
        yield* engine.autoArmLimitRecovery({ commandId, threadId: thread.id, limitRecovery });
      } else if (recovery.snooze === true && !recovery.autoResume && sweepArmed(recovery)) {
        // With auto-resume off, the recovery sweep armed a snooze that never resumes.
        // Stop keeps that record, so re-read for a Stop or a choice made since the snapshot.
        const fresh = (yield* projections.getShellSnapshot({ location: "active" })).threads.find(
          (candidate) => candidate.id === thread.id,
        );
        if (
          fresh === undefined ||
          fresh.latestRunStopRequested === true ||
          recoveryOf(fresh)?.requestId !== recovery.requestId
        ) {
          return;
        }
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`placement-${commandId}`),
          threadId: thread.id,
          limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, autoResume: true },
        });
      }
    });
    yield* armed.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.limit-arm-failed", { threadId: thread.id, cause }),
      ),
    );
  });

  const restartRefusalReason = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    nowMs: number,
    allowBackgroundCommand: boolean,
  ) {
    if (!isRestartableDelegate(thread)) return "thread is not a restartable delegate";
    if (isLive(thread)) return "thread is already running";
    if (thread.latestRunId === null) return "thread has no run to continue";
    if (
      thread.status === "completed" ||
      thread.status === "idle" ||
      thread.status === "rolled_back"
    ) {
      return `thread is ${thread.status}`;
    }
    if (thread.latestRunStopRequested === true) return "the run was stopped by a user";
    if (
      thread.pendingRuntimeRequest !== null ||
      (thread.pendingGuestMessageCount ?? 0) > 0 ||
      thread.hasActionableProposedPlan === true
    ) {
      return "thread is waiting for owner input";
    }
    if (thread.settledOverride === "settled") return "thread is settled";
    if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
      return "thread is snoozed";
    }
    if (
      thread.pendingBackgroundTasks?.some(
        (task) => !allowBackgroundCommand || task.kind !== "command" || task.needsUserAction,
      )
    ) {
      return "thread has pending background work";
    }
    const parentId = thread.lineage.parentThreadId;
    if (parentId !== null) {
      const parent = yield* projections
        .getThreadRecords(parentId, ["subagents"])
        .pipe(Effect.option);
      if (Option.isNone(parent) || parent.value.thread === undefined) {
        return "parent thread could not be verified";
      }
      if (
        parent.value.thread.archivedAt !== null ||
        parent.value.thread.deletedAt !== null ||
        parent.value.thread.settledOverride === "settled"
      ) {
        return "parent thread is no longer active";
      }
      const task = parent.value.subagents?.find(
        (candidate) => candidate.origin === "app_owned" && candidate.childThreadId === thread.id,
      );
      if (task?.cancelledRunId !== undefined && task.cancelledRunId === thread.latestRunId) {
        return "delegated task was cancelled";
      }
    }
    return null;
  });

  const notifyParent = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    move: Move,
  ) {
    const parentId = thread.lineage.parentThreadId;
    if (inPlace(move)) return;
    if (parentId === null || thread.lineage.relationshipToParent !== "subagent") return;
    const parent = yield* projections.getThreadRecords(parentId, ["subagents"]);
    const task = parent.subagents.find(
      (candidate) => candidate.origin === "app_owned" && candidate.childThreadId === thread.id,
    );
    if (task === undefined || parent.thread.archivedAt !== null) return;
    const key = `${thread.id}:${move.runId}`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:placement-parent-notice:${key}`),
      threadId: parentId,
      messageId: MessageId.make(`message:placement-parent-notice:${key}`),
      text: parentNoticeText(thread.id, move.from, move.to, move.reason),
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: thread.id },
        outcome: "updated",
        summary: `Delegated task moved to ${label(move.to)}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  /**
   * Counts a move in the load the rest of this sweep decides with, so an account sheds only the
   * threads it cannot carry and its target fills up as threads arrive.
   */
  const countMove = (threadId: ThreadId, to: ModelSelection | null) => {
    const from = book.countedOn.get(threadId);
    if (from !== undefined) {
      book.running.set(from, Math.max(0, (book.running.get(from) ?? 0) - 1));
      book.countedOn.delete(threadId);
    }
    if (to === null) return;
    const key = placementEntryKey(to);
    book.running.set(key, (book.running.get(key) ?? 0) + 1);
    book.countedOn.set(threadId, key);
  };

  const continueOn = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    move: Move,
    resumed = false,
  ) {
    const key = `${thread.id}:${move.runId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`placement-move:${key}`),
      messageId: placementMoveMessageId(thread.id, move.runId),
      threadId: thread.id,
      // The Continue button's way, which ends limit recovery's snooze and passes queued messages.
      ...(resumed
        ? { manualContinuationOfRunId: move.runId }
        : { expectedLatestRunId: move.runId }),
      modelSelection: move.to,
      text: resumed ? "" : continuationText(move.from, move.to, move.reason),
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    });
    yield* recordMoveNotice(thread, resumed ? { ...move, kind: "resume" } : move);
    yield* notifyParent(thread, move).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.parent-notice-failed", { threadId: thread.id, cause }),
      ),
    );
  });

  /** Queues `messages` behind the active run, ahead of every message already waiting that may be passed. */
  const queueAhead = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    messages: ReadonlyArray<{
      readonly messageId: MessageId;
      readonly modelSelection: ModelSelection;
      readonly text: string;
    }>,
  ) {
    const queued = yield* projections.getThreadRecords(thread.id, ["runs", "messages"]).pipe(
      Effect.map(queuedRunsInDeliveryOrder),
      Effect.orElseSucceed(() => []),
    );
    for (const message of messages) {
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(message.messageId),
        threadId: thread.id,
        ...message,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
      });
    }
    if (queued.length === 0) return;
    const runs = (yield* projections.getThreadRecords(thread.id, ["runs"])).runs;
    for (const message of messages) {
      const run = runs.find(
        (candidate) =>
          candidate.userMessageId === message.messageId && candidate.status === "queued",
      );
      if (run === undefined) continue;
      // Ahead of the first queued message that may be passed (completions may not be).
      for (const before of queued) {
        const placed = yield* threads
          .dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make(`placement-reorder:${message.messageId}:${before.id}`),
            threadId: thread.id,
            runId: run.id,
            beforeRunId: before.id,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          );
        if (placed) break;
      }
    }
  });

  // A live run moves through its thread's queue: `/compact` on the account it leaves, then the
  // continuation on the new one, both queued ahead of any message already waiting, and only then
  // the interrupt. The thread runs them the moment the interrupt ends the run, with nothing left
  // for placement to wait for. Returns true once queued, or why the move was not made.
  const startMove = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    move: Move,
    compactOnFrom: boolean,
  ) {
    if (inPlace(move) && !compactOnFrom && move.pauses !== true) {
      return "its account has no usage left to compact with";
    }
    const key = `${thread.id}:${move.runId}`;
    const compactMessageId = compactOnFrom
      ? MessageId.make(`${PLACEMENT_COMPACTION_MESSAGE_ID_PREFIX}${key}`)
      : null;
    const continueMessageId = placementMoveMessageId(thread.id, move.runId);
    yield* queueAhead(thread, [
      ...(compactMessageId === null
        ? []
        : [{ messageId: compactMessageId, modelSelection: move.from, text: "/compact" }]),
      {
        messageId: continueMessageId,
        modelSelection: move.to,
        text: continuationText(move.from, move.to, move.reason, move.pauses ? "pause" : "move"),
      },
    ]);
    queuedMoves.set(thread.id, { ...move, compactMessageId, continueMessageId });
    // A run that ended on its own meanwhile cannot be interrupted; its queue starts anyway.
    yield* threads
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`placement-interrupt:${thread.id}:${move.runId}`),
        threadId: thread.id,
        runId: move.runId,
        reason: move.pauses
          ? `Placement: pausing at the account's minimum. ${move.reason}`
          : inPlace(move)
            ? `Placement: compacting before the limit. ${move.reason}`
            : `Placement: moving to ${label(move.to)}. ${move.reason}`,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logInfo("placement.interrupt-skipped", { threadId: thread.id, cause }),
        ),
      );
    yield* recordMoveNotice(thread, move.pauses ? { ...move, kind: "pause" } : move);
    yield* notifyParent(thread, move).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.parent-notice-failed", { threadId: thread.id, cause }),
      ),
    );
    return true as const;
  });

  // Watches the moves the queue carries until their continuation starts. A run that fails on its
  // usage limit stops the queue behind it while that provider is limited (the `/compact` on the
  // spent account would fail the same way), so the continuation is taken out of the queue and
  // started on its own.
  const settleQueuedMoves = Effect.fnUntraced(function* (
    shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
    settings: ServerSettingsData,
    nowMs: number,
    loadedProviders?: ReadonlyArray<ServerProvider>,
  ) {
    if (queuedMoves.size === 0) return;
    const providers = loadedProviders ?? (yield* registry.getProviders);
    if (loadedProviders === undefined) {
      book.sources = yield* usageSources.current;
    }
    const byId = new Map(shellThreads.map((thread) => [thread.id, thread]));
    for (const [threadId, move] of queuedMoves) {
      const thread = byId.get(threadId);
      if (thread === undefined || thread.archivedAt !== null) {
        queuedMoves.delete(threadId);
        continue;
      }
      const records = yield* projections.getThreadRecords(threadId, ["runs"]).pipe(Effect.option);
      // A failed read says nothing about the queue; look again next sweep.
      if (Option.isNone(records)) continue;
      const runs = records.value.runs;
      const continuation = runs.find((run) => run.userMessageId === move.continueMessageId);
      if (continuation === undefined || continuation.status !== "queued") {
        // Started, or the owner took it out of the queue.
        queuedMoves.delete(threadId);
        continue;
      }
      // A provider out of usage stops the queue without marking it held.
      const stopped =
        continuation.queueHeld === true ||
        (thread.status === "failed" && thread.lastErrorClass === "usage_limit");
      if (isLive(thread) || !stopped) continue;
      queuedMoves.delete(threadId);
      for (const run of runs) {
        if (
          run.status !== "queued" ||
          (run.userMessageId !== move.continueMessageId &&
            run.userMessageId !== move.compactMessageId)
        ) {
          continue;
        }
        yield* threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`placement-unqueue:${run.id}`),
            threadId,
            runId: run.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("placement.unqueue-failed", { threadId, cause }),
            ),
          );
      }
      const profileId = placementProfileOfTags(thread.tags);
      const decision =
        profileId === null
          ? null
          : decideProfile(book, {
              profileId,
              settings,
              providers,
              now: nowMs,
              projectId: thread.projectId,
            });
      const target = decision?.ranked.find((entry) => sameEntry(entry.selection, move.to));
      if (decision === null || target === undefined) continue;
      // A paused thread's account takes nothing now. Its turn is held at its start, which is what
      // arms the resume.
      if (
        move.pauses !== true &&
        (!placementAcceptsNewWork(target) || placementLimitedUntil(book, move.to, nowMs) !== null)
      ) {
        continue;
      }
      if (thread.latestRunId !== null) handledFailures.add(`${threadId}:${thread.latestRunId}`);
      const key = `${threadId}:${move.runId}`;
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`placement-move-held:${key}`),
          messageId: placementHeldMoveMessageId(threadId, move.runId),
          threadId,
          ...(thread.latestRunId === null ? {} : { expectedLatestRunId: thread.latestRunId }),
          modelSelection: move.to,
          text: continuationText(move.from, move.to, move.reason, move.pauses ? "pause" : "move"),
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.held-continue-failed", { threadId, cause }),
          ),
        );
    }
  });

  /** Whether the run failed on a limit a banked reset has cleared since. */
  const metRefilledLimit = (thread: OrchestrationV2ThreadShell) => {
    const failedAt = failedAtOf(thread);
    const requestedAt =
      thread.latestRunRequestedAt == null
        ? failedAt
        : DateTime.toEpochMillis(thread.latestRunRequestedAt);
    return placementRefilledSince(book, thread.modelSelection, { requestedAt, failedAt });
  };

  /**
   * Whether the limit that stopped the run may be gone before its reset: a banked reset refilled
   * the account, or the account's rule or usage changed. The account's own state then decides.
   */
  const limitLifted = (
    thread: OrchestrationV2ThreadShell,
    settings: ServerSettingsData,
    providers: ReadonlyArray<ServerProvider>,
    nowMs: number,
  ) => {
    if (thread.status !== "failed" || thread.lastErrorClass !== "usage_limit") return false;
    const failedAt = failedAtOf(thread);
    if (metRefilledLimit(thread)) {
      const reset = Date.parse(thread.usageLimitResetAt ?? "");
      // Once its reset passed, whether a run resumes was settled then.
      return Number.isFinite(reset) ? reset > nowMs : nowMs - failedAt <= LIMIT_FAILURE_WINDOW_MS;
    }
    const account = placementAccountKey(thread.modelSelection);
    const rule = settings.placementRules[account];
    if (!stoppedAtMinimum(thread)) {
      if (nowMs - failedAt > LIMIT_FAILURE_WINDOW_MS) return false;
      if (heldLaunch(thread)) return true;
      // A peer may have used the last credit before this host saw the refusal, even before startup.
      if (!rule?.useBankedResets || book.refilledAccounts.has(account)) return false;
      const reading = placementReading(thread.modelSelection, providers, book.sources, nowMs);
      return (
        reading?.resetCredits?.availableCount === 0 &&
        reading.checkedAt > failedAt &&
        reading.windows.length > 0
      );
    }
    if (nowMs - failedAt < SWEEP_EVERY_MS) return false;
    // An unread account ranks as free, so only a reading or a rule without a minimum counts.
    const reading = placementReading(thread.modelSelection, providers, book.sources, nowMs);
    return (
      (rule?.minSessionPercent === undefined &&
        rule?.minWeeklyPercent === undefined &&
        rule?.minCreditPercent === undefined) ||
      (reading !== null && reading.windows.length > 0)
    );
  };

  const { pendingResets, nextResetWait } = book;

  /** The banked resets that expire: each stays until a reading that tells no longer lists it. */
  const expiringResets = new Map<
    string,
    PlacementExpiringReset & { readonly holder: string; readonly account: string }
  >();
  /** When each banked reset about to expire is tried again; never once the provider answered. */
  const expiringResetTries = new Map<string, number>();
  let nextExpiringResetAt = Infinity;

  /** Whether banked resets need a sweep now instead of at the next interval. */
  const resetWorkDue = (nowMs: number) =>
    nowMs >= nextExpiringResetAt ||
    [...pendingResets.values()].some((pending) => nowMs >= pending.until);

  /** Whether a banked reset is about to bring the stopped thread's account back, so it stays there. */
  const waitsForBankedReset = (thread: OrchestrationV2ThreadShell, nowMs: number) => {
    const pending = pendingResets.get(placementAccountKey(thread.modelSelection));
    return (
      pending !== undefined &&
      nowMs < pending.until &&
      !isLive(thread) &&
      thread.lastErrorClass === "usage_limit" &&
      !stoppedAtMinimum(thread)
    );
  };

  const redeem = Effect.fnUntraced(function* (input: ProviderConsumeResetCreditInput) {
    if ("sourceId" in input) return (yield* usageSources.consumeResetCredit(input)).outcome;
    const instance = yield* instances.getInstance(input.instanceId);
    if (instance?.consumeResetCredit === undefined) return "noCredit" as const;
    return yield* instance.consumeResetCredit(input.creditId);
  });

  /** Null when the provider did not answer. */
  const redeemForRule = (account: string, input: ProviderConsumeResetCreditInput) =>
    redeem(input).pipe(
      Effect.tap((outcome) => Effect.logInfo("placement.banked-reset", { account, outcome })),
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("placement.banked-reset-failed", { account, cause }), null),
      ),
    );

  /**
   * Uses a banked reset on each account whose week ran out, where its rule says so. A credit cannot be
   * given back and every linked environment sees the same account run out, so one is used only on
   * a reading taken just now, and not while one used elsewhere has yet to show.
   */
  const useBankedResets = Effect.fnUntraced(function* (
    selections: ReadonlyArray<ModelSelection>,
    settings: ServerSettingsData,
    loadedProviders: ReadonlyArray<ServerProvider>,
    nowMs: number,
  ) {
    let providers = loadedProviders;
    for (const account of pendingResets.keys()) {
      if (!selections.some((selection) => placementAccountKey(selection) === account)) {
        pendingResets.delete(account);
      }
    }
    for (const selection of selections) {
      const account = placementAccountKey(selection);
      if (settings.placementRules[account]?.useBankedResets !== true) {
        pendingResets.delete(account);
        continue;
      }
      const readingAt = (at: number) => placementReading(selection, providers, book.sources, at);
      let known = pendingResets.get(account);
      if (known === undefined) {
        const banked = dueBankedReset(book, selection, { settings, providers, now: nowMs });
        if (banked === null) continue;
        known = {
          until: nowMs + BANKED_RESET_HOLD_MS,
          banked,
          before: readingAt(nowMs),
          nextReadAt: nowMs,
          used: false,
          resets: [],
        };
        pendingResets.set(account, known);
      }
      const pending = known;
      const finish = (at: number, used: boolean) => {
        pendingResets.delete(account);
        nextResetWait.set(account, {
          spent: at + (used ? BANKED_RESET_RETRY_MS : BANKED_RESET_RECHECK_MS),
          refused: at + BANKED_RESET_RETRY_MS,
        });
      };
      /** Ends the wait once the usage shows the refill, whichever machine used the reset. */
      const settled = (at: number) => {
        const now = readingAt(at);
        if (!showsRefill(pending.before, now)) {
          pending.before = now ?? pending.before;
          return false;
        }
        recordPlacementRefill(book, selection, selections, { at, resets: pending.resets });
        finish(at, true);
        return true;
      };
      const readAndUse = Effect.gen(function* () {
        pending.nextReadAt = nowMs + SWEEP_EVERY_MS;
        yield* "sourceId" in pending.banked.input
          ? usageSources.refresh
          : registry.refreshUsageLimits(pending.banked.input.instanceId, { fresh: true });
        providers = yield* registry.getProviders;
        book.sources = yield* usageSources.current;
        // The refresh takes a while, and the rule or the profiles may have changed meanwhile.
        const current = yield* settingsService.getSettings;
        if (
          current.placementRules[account]?.useBankedResets !== true ||
          !enabledSelections(current).some((other) => placementAccountKey(other) === account)
        ) {
          pendingResets.delete(account);
          return;
        }
        const readAt = yield* currentTime;
        if (settled(readAt) || pending.used) return;
        const due = placementBankedReset(selection, providers, book.sources, readAt);
        const fresh = readingAt(readAt);
        if (due === null && fresh !== null && placementOnlySessionSpent(fresh, readAt)) {
          pendingResets.delete(account);
          return;
        }
        // A pool can name another of its accounts now, which this refresh may not have read.
        if (due === null || !sameResetAccount(pending.banked.input, due.input)) return;
        pending.used = creditUsed(pending.banked.credits, due.credits);
        if (pending.used || !(due.checkedAt > pending.banked.checkedAt)) return;
        pending.used = true;
        const resets = (pending.before?.windows ?? []).flatMap((window) => {
          const reset = Date.parse(window.resetsAt ?? "");
          return isUsageSpent(window.usedPercent) && Number.isFinite(reset) ? [reset] : [];
        });
        const outcome = yield* redeemForRule(account, due.input);
        providers = yield* registry.getProviders;
        book.sources = yield* usageSources.current;
        const at = yield* currentTime;
        // Any other outcome can also mean that another machine was faster; the usage tells.
        if (outcome === "reset" || outcome === "alreadyRedeemed") {
          pending.resets = resets;
          recordPlacementRefill(book, selection, selections, { at, resets });
        }
        settled(at);
      });
      if (settled(nowMs)) continue;
      const expired = nowMs >= pending.until;
      if (expired || nowMs >= pending.nextReadAt) yield* readAndUse;
      if (expired && pendingResets.get(account) === pending) {
        finish(yield* currentTime, pending.used);
      }
    }
    return providers;
  });

  /**
   * Uses each banked reset just before it expires, where its account's rule says so. It would be
   * lost anyway and is redeemed by its id, so unlike at 0% this needs no fresh reading: one that
   * another machine used first is answered as such.
   */
  const useExpiringResets = Effect.fnUntraced(function* (
    selections: ReadonlyArray<ModelSelection>,
    settings: ServerSettingsData,
    providers: ReadonlyArray<ServerProvider>,
    nowMs: number,
  ) {
    const ruled = new Set<string>();
    for (const selection of selections) {
      const account = placementAccountKey(selection);
      if (settings.placementRules[account]?.useBankedResets !== true) continue;
      ruled.add(account);
      const read = placementExpiringResets(selection, providers, book.sources, nowMs);
      for (const { holder, resets } of read) {
        for (const [key, known] of expiringResets) {
          if (known.holder === holder) expiringResets.delete(key);
        }
        for (const reset of resets) {
          expiringResets.set(`${holder}\n${reset.input.creditId}`, { ...reset, holder, account });
        }
      }
    }
    for (const [key, { account, expiresAt }] of expiringResets) {
      if (!ruled.has(account) || expiresAt <= nowMs) expiringResets.delete(key);
    }
    for (const key of expiringResetTries.keys()) {
      if (!expiringResets.has(key)) expiringResetTries.delete(key);
    }
    const dueAt = (key: string, expiresAt: number) =>
      Math.max(expiresAt - BANKED_RESET_EXPIRY_LEAD_MS, expiringResetTries.get(key) ?? 0);
    let used = false;
    for (const [key, { account, input, expiresAt }] of expiringResets) {
      if (nowMs < dueAt(key, expiresAt)) continue;
      const outcome = yield* redeemForRule(account, input);
      used ||= outcome !== null;
      expiringResetTries.set(
        key,
        outcome === null ? (yield* currentTime) + EXPIRING_RESET_RETRY_MS : Infinity,
      );
    }
    nextExpiringResetAt = Math.min(
      ...[...expiringResets].map(([key, { expiresAt }]) => dueAt(key, expiresAt)),
    );
    if (!used) return providers;
    book.sources = yield* usageSources.current;
    return yield* registry.getProviders;
  });

  /** When this server started each session window of an account, until a reading shows it running. */
  const sessionStarts = new Map<string, number>();
  /** When a session window that did not start may be tried again. */
  const sessionStartRetries = new Map<string, number>();

  /**
   * Starts the session window of each account whose rule asks for it and has none running, with a
   * request as small as T3 Code sends: a window's reset counts from its first request, so work
   * that begins later finds part of the wait already over.
   */
  const startSessionWindows = Effect.fnUntraced(function* (
    selections: ReadonlyArray<ModelSelection>,
    settings: ServerSettingsData,
    loadedProviders: ReadonlyArray<ServerProvider>,
    nowMs: number,
  ) {
    /** The reading of an account that can start a window now; null while one runs or nothing may. */
    const idleReading = (
      selection: ModelSelection,
      providers: ReadonlyArray<ServerProvider>,
      at: number,
    ) => {
      const reading = placementReading(selection, providers, book.sources, at);
      const session = reading === null ? null : placementSession(reading, at);
      if (reading === null || session === null) return null;
      // Models of one account can count against windows of their own.
      const key = `${placementAccountKey(selection)}\n${session.id}`;
      const window =
        reading.identity === null ? null : placementWindow(reading.identity, session.id);
      if (!session.idle) {
        sessionStarts.delete(key);
        if (window !== null) recordWindowStart(book, window, null);
        return null;
      }
      return (window !== null && peerWindowStarts(book, window, at).length > 0) ||
        placementLimitedUntil(book, selection, at) !== null ||
        placementSelectionOutOfUsage(selection, providers, book.sources, at)
        ? null
        : { ...reading, key, window };
    };
    const start = Effect.fnUntraced(function* (
      { instanceId, model }: ModelSelection,
      known: PlacementReading & { readonly key: string; readonly window: PlacementWindow | null },
    ) {
      const refresh = known.fromHub
        ? usageSources.refresh
        : registry.refreshUsageLimits(instanceId, { fresh: true });
      yield* refresh;
      book.sources = yield* usageSources.current;
      const selection = { instanceId, model };
      const reading = idleReading(selection, yield* registry.getProviders, yield* currentTime);
      if (reading === null) {
        sessionStartRetries.delete(known.key);
        return;
      }
      // A failed refresh leaves the old reading, which can't tell whether the next window runs.
      if (!(reading.checkedAt > known.checkedAt)) return;
      const { window } = reading;
      const at = yield* currentTime;
      // The usage can show a window started here late, or never when a gateway sent the request
      // elsewhere. Each try reads it again, so the start is forgotten before that window ends.
      if (
        at < (sessionStarts.get(known.key) ?? -Infinity) + PLACEMENT_SESSION_MS ||
        (window !== null && startsWindow(book, window, at))
      ) {
        return;
      }
      const instance = yield* instances.getInstance(instanceId);
      if (instance?.enabled !== true) return;
      // The next sweep tries again once the server that starts it instead no longer reports it.
      if (window !== null && !(yield* peers.claimWindowStart(window))) {
        sessionStartRetries.delete(known.key);
        return;
      }
      yield* instance.textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "Hi",
          modelSelection: selection,
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (window !== null) recordWindowStart(book, window, null);
            }),
          ),
        );
      sessionStarts.set(known.key, yield* currentTime);
      yield* Effect.logInfo("placement.session-started", {
        account: placementAccountKey(selection),
      });
      yield* refresh;
    });
    for (const selection of selections) {
      const account = placementAccountKey(selection);
      if (settings.placementRules[account]?.autoStartSession !== true) continue;
      const reading = idleReading(selection, loadedProviders, nowMs);
      if (reading === null || nowMs < (sessionStartRetries.get(reading.key) ?? 0)) continue;
      sessionStartRetries.set(reading.key, nowMs + SESSION_START_RETRY_MS);
      yield* start(selection, reading).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("placement.session-start-failed", { account, cause }),
        ),
        Effect.forkIn(scope),
      );
    }
  });

  /**
   * A stopped delegate in a profile: restarts it on the profile's next account that can take
   * work, after a backoff and at most RESTART_MAX_ATTEMPTS_PER_HOUR times an hour. True once
   * this run's restart is dispatched.
   */
  const restartDelegate = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    profileId: string,
    settings: ServerSettingsData,
    providers: ReadonlyArray<ServerProvider>,
    nowMs: number,
  ) {
    if (thread.latestRunId === null) return false;
    const failureKey = `${thread.id}:${thread.latestRunId}`;
    if (handledFailures.has(failureKey)) return true;
    const decision = decideProfile(book, {
      profileId,
      settings,
      providers,
      now: nowMs,
      projectId: thread.projectId,
      arriving: thread.id,
    });
    if (decision === null) return false;
    const lifted = limitLifted(thread, settings, providers, nowMs);
    const waits = waitsForBankedReset(thread, nowMs);
    const resumesHere =
      lifted &&
      decision.ranked.some(
        (entry) =>
          sameEntry(entry.selection, thread.modelSelection) && placementAcceptsNewWork(entry),
      );
    const keepsShell =
      (waits || resumesHere) &&
      providers.some(
        (provider) =>
          provider.instanceId === thread.modelSelection.instanceId &&
          provider.driver === "claudeAgent",
      );
    const refusalOf = (candidate: OrchestrationV2ThreadShell) =>
      restartRefusalReason(
        lifted || waits ? withoutRecoverySnooze(candidate) : candidate,
        nowMs,
        keepsShell,
      );
    if ((yield* refusalOf(thread)) !== null) return false;
    // It neither moves nor reports back as failed.
    if (waits) return true;
    const keepsResume = (candidate: OrchestrationV2ThreadShell) =>
      lifted ? !resumesEarly(candidate, nowMs) : recoveryOwnsResume(candidate);
    const history = restartHistory.get(thread.id) ?? [];
    const outcome: DelegateRestartOutcome = evaluateDelegateRestart({
      thread,
      failedAt: failedAtOf(thread),
      usageLimitResetAt: Date.parse(thread.usageLimitResetAt ?? ""),
      limitLifted: lifted,
      decision,
      policy: settings.placementPolicy,
      history,
      now: nowMs,
    });
    const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    if (outcome.type === "gave_up") {
      restartHistory.set(thread.id, [
        ...history,
        { runId: thread.latestRunId, at: nowMs, state: "gave_up" },
      ]);
      yield* Effect.logInfo("placement.delegate-restart-gave-up", {
        threadId: thread.id,
        reason: outcome.reason,
      });
      yield* recordMoveNotice(thread, {
        kind: "gave_up",
        runId: thread.latestRunId,
        from: thread.modelSelection,
        to: thread.modelSelection,
        reason: outcome.reason,
        at,
      });
      return false;
    }
    if (outcome.type === "waiting_for_reset") yield* waitForReset(thread, settings, nowMs);
    if (outcome.type !== "restart") return false;
    const sameAccount = sameEntry(outcome.to, thread.modelSelection);
    if (sameAccount && keepsResume(thread)) return false;
    // Re-read right before dispatch: the thread may have moved on since the snapshot.
    const fresh = (yield* projections.getShellSnapshot({ location: "active" })).threads.find(
      (candidate) => candidate.id === thread.id,
    );
    if (
      fresh === undefined ||
      fresh.archivedAt !== null ||
      fresh.latestRunId !== thread.latestRunId ||
      !sameEntry(fresh.modelSelection, thread.modelSelection) ||
      placementProfileOfTags(fresh.tags) !== profileId ||
      (sameAccount && keepsResume(fresh)) ||
      (yield* refusalOf(fresh)) !== null
    ) {
      return false;
    }
    const runId = thread.latestRunId;
    handledFailures.add(failureKey);
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`placement-restart:${failureKey}`),
        messageId: placementRestartMessageId(thread.id, runId),
        threadId: thread.id,
        ...(lifted && sameAccount
          ? { manualContinuationOfRunId: runId, text: "" }
          : { expectedLatestRunId: runId, text: outcome.prompt }),
        modelSelection: outcome.to,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.tapError(() => Effect.sync(() => handledFailures.delete(failureKey))));
    restartHistory.set(thread.id, [...history, { runId, at: nowMs, state: "continued" }]);
    const move = { runId, from: thread.modelSelection, to: outcome.to, reason: outcome.reason, at };
    yield* recordMoveNotice(fresh, { kind: "restart", ...move });
    yield* notifyParent(fresh, move).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.parent-notice-failed", { threadId: thread.id, cause }),
      ),
    );
    return true;
  });

  const waitingForCapacity = new Map<ThreadId, RunId>();
  /**
   * The account each thread was handed over off, with its `/compact` queued: one per thread until
   * that account takes work again, so the `/compact` run and wakes there queue no more.
   */
  const handovers = new Map<ThreadId, ModelSelection>();
  const handedOverFrom = (thread: OrchestrationV2ThreadShell) => {
    const from = handovers.get(thread.id);
    return from !== undefined && sameEntry(from, thread.modelSelection);
  };
  // The failure move below skips these threads, so they keep waiting for the reset instead.
  const movesNow = (thread: OrchestrationV2ThreadShell, nowMs: number) =>
    thread.pendingRuntimeRequest === null &&
    thread.settledOverride !== "settled" &&
    (thread.snoozedUntil == null || DateTime.toEpochMillis(thread.snoozedUntil) <= nowMs);
  // A continuation is refused while anything is queued, so such a thread keeps waiting instead.
  const hasQueuedRun = (thread: OrchestrationV2ThreadShell) =>
    projections.getThreadRecords(thread.id, ["runs"]).pipe(
      Effect.map(({ runs }) => runs.some((run) => run.status === "queued")),
      Effect.orElseSucceed(() => true),
    );
  const isCompacting = (thread: OrchestrationV2ThreadShell) =>
    projections
      .getThreadRecords(thread.id, ["runs", "messages", "turnItems"], {
        runIds: thread.activeRunId === null ? [] : [thread.activeRunId],
        messageRunIds: thread.activeRunId === null ? [] : [thread.activeRunId],
        messageRoles: ["user"],
        turnItemRunIds: [thread.activeRunId],
        turnItemTypes: ["compaction"],
      })
      .pipe(
        Effect.map(({ runs, messages, turnItems }) => {
          // The agent also compacts by itself in the middle of a turn.
          if (turnItems.some((item) => item.status === "running")) return true;
          const active = runs.find((run) => run.id === thread.activeRunId);
          const prompt = messages.find((message) => message.id === active?.userMessageId);
          return prompt !== undefined && isCompactionCommandMessage(prompt);
        }),
        Effect.orElseSucceed(() => false),
      );
  const compactedWindow = new Map<ThreadId, { model: string; reset: string }>();

  let hubsRead = false;

  const sweepOnce = Effect.fn("PlacementWorker.sweep")(function* () {
    const settings = yield* settingsService.getSettings;
    if (!hubsRead && Object.values(settings.usageLimitSources).some((source) => source.enabled)) {
      // After a restart, a refusal the account has recovered from would move its threads until the
      // first reading.
      if ((yield* usageSources.current).length === 0) {
        yield* usageSources.refresh.pipe(Effect.timeoutOption("15 seconds"));
      }
      hubsRead = true;
    }
    const nowMs = yield* currentTime;
    const shell = yield* projections.getShellSnapshot({ location: "active" });
    // Share provider rejections across all profile paths.
    for (const thread of shell.threads) {
      if (waitingForCapacity.get(thread.id) !== thread.latestRunId) {
        waitingForCapacity.delete(thread.id);
      }
      const failedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
      if (isUnroutable(thread)) recordUnroutableEntry(book, thread.modelSelection, failedAt);
      if (thread.status !== "failed" || thread.lastErrorClass !== "usage_limit") continue;
      // The provider never refused it, and linked environments keep to their own rules.
      if (stoppedAtMinimum(thread) || heldLaunch(thread) || metRefilledLimit(thread)) continue;
      recordPlacementLimit(
        book,
        thread.modelSelection,
        failedAt,
        Date.parse(thread.usageLimitResetAt ?? ""),
      );
    }

    // A change to the profile threads is acted on at once; otherwise every 30 seconds.
    const fingerprint = `${profileThreadFingerprint(shell.threads)}\n${encodeSettingsFingerprint({
      profiles: settings.placementProfiles,
      rules: settings.placementRules,
      policy: settings.placementPolicy,
    })}`;
    if (
      fingerprint === lastProfileFingerprint &&
      nowMs - lastSweepMs < SWEEP_EVERY_MS &&
      !resetWorkDue(nowMs)
    ) {
      yield* settleQueuedMoves(shell.threads, settings, nowMs);
      return;
    }
    lastSweepMs = nowMs;
    lastProfileFingerprint = fingerprint;

    if (Object.keys(settings.placementProfiles).length === 0) {
      queuedMoves.clear();
      pendingResets.clear();
      nextExpiringResetAt = Infinity;
      return;
    }
    const entries = new Map<string, ModelSelection>();
    for (const profile of Object.values(settings.placementProfiles)) {
      for (const entry of profile.entries) {
        if (isPlacementProfileEntry(entry)) continue;
        entries.set(placementEntryKey(entry.selection), entry.selection);
      }
    }
    book.sources = yield* usageSources.current;
    // Before anything moves: a thread whose account comes back stays there.
    const enabled = enabledSelections(settings);
    const providers = yield* useExpiringResets(
      enabled,
      settings,
      yield* useBankedResets(enabled, settings, yield* registry.getProviders, nowMs),
      nowMs,
    );

    yield* startSessionWindows(enabled, settings, providers, nowMs);

    yield* settleQueuedMoves(shell.threads, settings, nowMs, providers);

    // Load: every live run counts against its account, whatever started it.
    book.running.clear();
    book.countedOn.clear();
    for (const thread of shell.threads) {
      if (!isLive(thread)) continue;
      const move = queuedMoves.get(thread.id);
      // A paused thread's continuation does not start, so it no longer counts.
      if (move?.pauses) continue;
      // A thread on its way out still runs here until its continuation starts on the target.
      countMove(thread.id, move?.to ?? thread.modelSelection);
    }
    const spent = new Map<string, number>();
    for (const [key, selection] of entries) {
      const reading = placementReading(selection, providers, book.sources, nowMs);
      const windows = reading?.windows ?? null;
      const checkedAt =
        reading !== null && Number.isFinite(reading.checkedAt) ? reading.checkedAt : nowMs;
      const session = windows?.find(isPlacementSession);
      if (session !== undefined) {
        recordSessionSample(book, key, {
          at: checkedAt,
          used: session.usedPercent,
          running: book.running.get(key) ?? 0,
        });
      }
      const weekly = windows?.find((window) => window.kind === "weekly");
      if (weekly !== undefined) {
        recordWeeklySample(book, key, {
          at: checkedAt,
          used: weekly.usedPercent,
          running: book.running.get(key) ?? 0,
        });
      }
      // Linked environments hear of an account this host reads as spent, until it resets.
      if (!placementSelectionOutOfUsage(selection, providers, book.sources, nowMs)) continue;
      const resets = (windows ?? []).flatMap((window) => {
        const reset = Date.parse(window.resetsAt ?? "");
        return isUsageSpent(window.usedPercent) && reset > nowMs ? [reset] : [];
      });
      if (resets.length === 0) continue;
      const cooldownKey = placementCooldownKey(selection);
      spent.set(cooldownKey, Math.max(spent.get(cooldownKey) ?? 0, ...resets));
    }
    book.spentUntilByAccount = spent;

    // Usage readings refresh on their own only while a client shows provider status. A refusal
    // held here ends early only on a later reading, and a running thread is moved at a reserve
    // sized for one reading interval, so either keeps the readings coming.
    const readEvery = Duration.toMillis(
      resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    );
    const readAt = Math.min(...book.sources.map((source) => Date.parse(source.checkedAt)));
    if (
      readEvery > 0 &&
      book.sources.length > 0 &&
      !(nowMs - readAt < readEvery) &&
      nowMs - lastReadingRequestMs >= readEvery &&
      ([...entries.keys()].some((key) => (book.running.get(key) ?? 0) > 0) ||
        holdsReleasableLimit(book, entries.values(), nowMs))
    ) {
      lastReadingRequestMs = nowMs;
      yield* Effect.forkIn(usageSources.refresh, scope);
    }

    for (const [threadId, records] of restartHistory) {
      const kept = records.filter((record) => nowMs - record.at <= RESTART_MAX_AGE_MS);
      if (kept.length === 0) restartHistory.delete(threadId);
      else restartHistory.set(threadId, kept);
    }
    for (const thread of shell.threads) {
      if (thread.archivedAt !== null || isLive(thread) || !isRestartableDelegate(thread)) continue;
      const profileId = placementProfileOfTags(thread.tags);
      if (profileId === null || queuedMoves.has(thread.id)) continue;
      const restarted = yield* restartDelegate(thread, profileId, settings, providers, nowMs).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("placement.delegate-restart-failed", { threadId: thread.id, cause }),
            false,
          ),
        ),
      );
      // The parent's delivery held this failure for a move that is not coming.
      if (
        !restarted &&
        failedOnItsAccount(thread) &&
        thread.latestRunId !== null &&
        releaseDelegateFailure(
          book,
          thread.latestRunId,
          DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
          nowMs,
        )
      ) {
        yield* engine.recoverDelegatedTask(thread.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.delegate-release-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      }
    }

    for (const threadId of handovers.keys()) {
      if (!shell.threads.some((thread) => thread.id === threadId)) handovers.delete(threadId);
    }
    for (const thread of shell.threads) {
      // An idle handed-over thread is still looked at, to forget the handover once its account recovers.
      if (!isLive(thread) && !failedOnItsAccount(thread) && !handovers.has(thread.id)) continue;
      const profileId = placementProfileOfTags(thread.tags);
      if (profileId === null || thread.archivedAt !== null || queuedMoves.has(thread.id)) continue;
      // Stopped delegates follow the restart policy below, whatever stopped them.
      if (!isLive(thread) && isRestartableDelegate(thread)) continue;
      const decision = decideProfile(book, {
        profileId,
        settings,
        providers,
        now: nowMs,
        projectId: thread.projectId,
        ...(isLive(thread) ? {} : { arriving: thread.id }),
      });
      if (decision === null) continue;
      const handedOff = handovers.get(thread.id);
      const handedOffEntry =
        handedOff && decision.ranked.find((entry) => sameEntry(entry.selection, handedOff));
      if (handedOffEntry && placementAcceptsNewWork(handedOffEntry)) handovers.delete(thread.id);
      if (!isLive(thread) && !failedOnItsAccount(thread)) continue;

      if (waitsForBankedReset(thread, nowMs)) continue;
      // A limit that resets soon is waited for on the same account, which keeps its prompt
      // cache, unless another account must take work before its weekly allowance is wasted,
      // the current account is no longer an active profile entry, or the thread was handed over
      // off it (its cache went with the `/compact`) and nothing queued blocks the move.
      const currentTarget = decision.ranked.find((entry) =>
        sameEntry(entry.selection, thread.modelSelection),
      );
      if (
        !isLive(thread) &&
        currentTarget !== undefined &&
        placementAcceptsNewWork(currentTarget) &&
        thread.latestRunId !== null &&
        limitLifted(thread, settings, providers, nowMs) &&
        resumesEarly(thread, nowMs) &&
        movesNow(withoutRecoverySnooze(thread), nowMs)
      ) {
        const failureKey = `${thread.id}:${thread.latestRunId}`;
        if (handledFailures.has(failureKey)) continue;
        handledFailures.add(failureKey);
        yield* continueOn(
          thread,
          {
            runId: thread.latestRunId,
            from: thread.modelSelection,
            to: thread.modelSelection,
            reason: stoppedAtMinimum(thread)
              ? "Its account is above its minimum again."
              : heldLaunch(thread)
                ? "Its account has usage again."
                : "A banked reset refilled its account.",
            at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
          },
          true,
        ).pipe(
          Effect.andThen(Effect.sync(() => countMove(thread.id, thread.modelSelection))),
          Effect.tapError(() => Effect.sync(() => handledFailures.delete(failureKey))),
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.resume-failed", { threadId: thread.id, cause }),
          ),
        );
        continue;
      }
      // Placement stopped this run itself, so it also resumes it, however far the reset is. Limit
      // recovery may have snoozed it first, without a resume.
      if (!isLive(thread) && stoppedAtMinimum(thread) && !movesNow(thread, nowMs)) {
        yield* waitForReset(thread, settings, nowMs);
        continue;
      }
      if (
        !isLive(thread) &&
        thread.status === "failed" &&
        thread.lastErrorClass === "usage_limit" &&
        currentTarget !== undefined &&
        currentTarget.state !== "disabled" &&
        currentTarget.state !== "unavailable" &&
        placementWaitsForReset({
          decision,
          policy: settings.placementPolicy,
          current: thread.modelSelection,
          failedAtMs: DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
          resetAtMs: Date.parse(thread.usageLimitResetAt ?? ""),
        }) &&
        (!handedOverFrom(thread) || !movesNow(thread, nowMs) || (yield* hasQueuedRun(thread)))
      ) {
        yield* waitForReset(thread, settings, nowMs);
        continue;
      }

      // A run that just failed on its account continues on the next one straight away.
      if (
        !isLive(thread) &&
        failedOnItsAccount(thread) &&
        thread.latestRunId !== null &&
        movesNow(thread, nowMs) &&
        nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <=
          (waitingForCapacity.get(thread.id) === thread.latestRunId
            ? MAX_CAPACITY_WAIT_MS
            : LIMIT_FAILURE_WINDOW_MS)
      ) {
        const failureKey = `${thread.id}:${thread.latestRunId}`;
        if (handledFailures.has(failureKey)) continue;
        const unroutable = isUnroutable(thread);
        const failed = {
          ...decision,
          ranked: decision.ranked.map((entry) =>
            sameEntry(entry.selection, thread.modelSelection)
              ? unroutable
                ? {
                    ...entry,
                    state: "unavailable" as const,
                    reason: `Its provider could not route ${thread.modelSelection.model}.`,
                  }
                : {
                    ...entry,
                    state: "exhausted" as const,
                    reason: entry.keepsMinimum?.reason ?? "It hit its usage limit.",
                  }
              : entry,
          ),
        };
        const target = placementMoveTarget(failed, thread.modelSelection);
        if (target === null) {
          waitingForCapacity.set(thread.id, thread.latestRunId);
          if (stoppedAtMinimum(thread)) yield* waitForReset(thread, settings, nowMs);
          continue;
        }
        waitingForCapacity.delete(thread.id);
        handledFailures.add(failureKey);
        yield* continueOn(thread, {
          runId: thread.latestRunId,
          from: thread.modelSelection,
          to: target.to,
          reason: target.reason,
          at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        }).pipe(
          Effect.andThen(Effect.sync(() => countMove(thread.id, target.to))),
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.limit-move-failed", { threadId: thread.id, cause }),
          ),
        );
        continue;
      }

      // A live run on an account past its switch point is stopped mid-turn and continued.
      if (!isLive(thread) || thread.activeRunId === null) continue;
      const own = decision.ranked.find((entry) =>
        sameEntry(entry.selection, thread.modelSelection),
      );
      const compactReason =
        own?.compactBeforeLimit ?? (own?.state === "over_threshold" ? own.reason : undefined);
      const window = {
        model: placementEntryKey(thread.modelSelection),
        reset: `${own?.session?.resetsAt ?? ""}\u0000${own?.weekly?.resetsAt ?? ""}`,
      };
      const previous = compactedWindow.get(thread.id);
      const canCompact =
        placementLimitedUntil(book, thread.modelSelection, nowMs) === null &&
        !placementSelectionOutOfUsage(thread.modelSelection, providers, book.sources, nowMs);
      const minimum = own?.state === "over_threshold" ? own.keepsMinimum : undefined;
      // The turn start holds a turn at the minimum itself, so one still starting is not queued
      // behind here. A compaction may go below the minimum; it is what makes leaving cheap.
      if (
        minimum !== undefined &&
        ((thread.activityRunStatus ?? thread.status) === "starting" ||
          (yield* isCompacting(thread)))
      ) {
        continue;
      }
      const planned =
        placementMoveTarget(decision, thread.modelSelection, { planned: true }) ??
        (minimum === undefined ? null : placementMoveTarget(decision, thread.modelSelection));
      const sameInstanceRunToLimit =
        minimum === undefined &&
        own?.state === "over_threshold" &&
        planned !== null &&
        planned.to.instanceId === thread.modelSelection.instanceId;
      const weeklyCompactInPlace =
        own?.state === "over_threshold" &&
        own.compactBeforeLimit !== undefined &&
        (book.running.get(placementEntryKey(thread.modelSelection)) ?? 0) <= 1;
      const pauses = minimum !== undefined && planned === null;
      const target = pauses
        ? { to: thread.modelSelection, reason: minimum.reason }
        : sameInstanceRunToLimit
          ? null
          : !weeklyCompactInPlace && planned !== null
            ? planned
            : canCompact && compactReason !== undefined && !Equal.equals(previous, window)
              ? { to: thread.modelSelection, reason: compactReason }
              : null;
      if (target === null) {
        // The account finishes this turn but takes no new one, so the next turn moves. Compact
        // right after this answer, while the prompt cache is warm, so the next account starts small.
        const next = decision.next;
        const runId = thread.activeRunId;
        // A same-instance move needs no compaction, and a `/compact` at the limit would fail.
        if (
          sameInstanceRunToLimit ||
          own === undefined ||
          placementAcceptsNewWork(own) ||
          own.compactBeforeLimit !== undefined ||
          next == null ||
          sameEntry(next, thread.modelSelection) ||
          !canCompact ||
          handedOverFrom(thread)
        ) {
          continue;
        }
        handovers.set(thread.id, thread.modelSelection);
        yield* queueAhead(thread, [
          {
            // No interrupt, so a plain `/compact` (see PLACEMENT_COMPACTION_MESSAGE_ID_PREFIX).
            messageId: placementHandoverCompactionMessageId(thread.id, runId),
            modelSelection: thread.modelSelection,
            text: "/compact",
          },
        ]).pipe(
          Effect.andThen(
            recordMoveNotice(thread, {
              runId,
              from: thread.modelSelection,
              to: next,
              reason: `Compacting after this turn, so the next one starts small on ${label(next)}. ${own.reason}`,
              at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("placement.handover-compact-failed", { threadId: thread.id, cause }),
          ),
        );
        continue;
      }
      const move: Move = {
        runId: thread.activeRunId,
        from: thread.modelSelection,
        to: target.to,
        reason: target.reason,
        at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        pauses,
      };
      // A thread that already compacted in this window pauses as it is.
      const compacts = canCompact && !(pauses && Equal.equals(previous, window));
      const started = yield* startMove(thread, move, compacts).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("placement.move-start-failed", { threadId: thread.id, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (started !== true) continue;
      if (inPlace(move)) compactedWindow.set(thread.id, window);
      if (!inPlace(move) || pauses) countMove(thread.id, pauses ? null : move.to);
    }
  });

  return {
    /** Sweeps never overlap. */
    sweep: () => lock.withPermits(1)(sweepOnce()),
    heartbeat: lock.withPermits(1)(
      Effect.gen(function* () {
        const now = options?.nowMs?.() ?? DateTime.toEpochMillis(yield* DateTime.now);
        if (lastSweepMs === 0 || now - lastSweepMs >= SWEEP_EVERY_MS || resetWorkDue(now)) {
          yield* sweepOnce();
        }
      }),
    ),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const worker = yield* makePlacementWorker();
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("placement", worker.heartbeat);
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const usage = yield* UsageLimitSources.UsageLimitSources;
    const events = yield* EventSink.EventSinkV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const settingsChanges = yield* settings.subscribeChanges;
    yield* forkParked(
      Stream.mergeAll(
        [
          events.stream().pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.created" ||
                event.type === "run.updated" ||
                event.type === "thread.created" ||
                event.type === "thread.archived" ||
                event.type === "thread.unarchived" ||
                event.type === "thread.deleted" ||
                event.type === "thread.tags-updated" ||
                event.type === "thread.metadata-updated" ||
                event.type === "thread.model-selection-updated",
            ),
            Stream.as(undefined),
            Stream.catchCause((cause) =>
              Stream.fromEffect(
                Effect.logWarning("placement.thread-observation-failed", { cause }),
              ),
            ),
          ),
          registry.streamChanges.pipe(Stream.as(undefined)),
          usage.streamChanges.pipe(Stream.as(undefined)),
          settingsChanges.pipe(Stream.as(undefined)),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Stream.groupedWithin(25, "100 millis"),
        Stream.runForEach(() =>
          worker
            .sweep()
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("placement.triggered-sweep-failed", { cause }),
              ),
            ),
        ),
      ),
    );
  }),
);
