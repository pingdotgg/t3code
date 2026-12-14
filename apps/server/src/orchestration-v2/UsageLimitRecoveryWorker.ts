import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { availableAccountSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AccountFallback } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Only limits hit this recently move accounts, so turning the setting on never wakes old threads.
const ACCOUNT_SWITCH_WINDOW_MS = 10 * 60 * 1000;

/** Continues a thread that just hit a usage limit on another account with usage left. */
export function limitSwitchCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: ServerSettingsValue;
    readonly nowMs: number;
    readonly excludedInstances: ReadonlySet<ProviderInstanceId>;
  },
) {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    input.nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) >
      ACCOUNT_SWITCH_WINDOW_MS ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > input.nowMs)
  )
    return null;
  const selection = thread.modelSelection;
  const next = availableAccountSelection({
    selection,
    providers: input.providers,
    excludedInstances: input.excludedInstances,
    sameModelOnly: thread.createdBy === "agent",
    now: input.nowMs,
    settings: input.settings,
    projectId: thread.projectId,
    exhausted: true,
  });
  if (next === null) return null;
  const identity = `${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${identity}`),
    messageId: MessageId.make(`limit-switch:${identity}`),
    threadId: thread.id,
    manualContinuationOfRunId: thread.latestRunId,
    modelSelection: next,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  } satisfies OrchestrationV2Command;
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  // A stale snapshot must not bounce a continuation straight back to the failed login.
  const limited = new Map<
    ProviderInstanceId,
    { until: number; failedAt: number; windowId: string | undefined }
  >();
  // A rejected switch is not retried every tick; the thread falls back to waiting for the reset.
  const attemptedSwitches = new Map<string, number>();
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      if (event.type === "run.updated" && event.payload.status === "completed") {
        const run = event.payload;
        const hold = limited.get(run.providerInstanceId);
        if (hold && run.startedAt && DateTime.toEpochMillis(run.startedAt) > hold.failedAt) {
          limited.delete(run.providerInstanceId);
        }
      }
      return affectsLimitRecovery(event) ? due.invalidate : Effect.void;
    }),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(registry.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(preferences.fallbackToAvailableAccounts
        ? { switchAccountsSince: DateTime.makeUnsafe(nowMs - ACCOUNT_SWITCH_WINDOW_MS) }
        : {}),
    });
    const providers = preferences.fallbackToAvailableAccounts ? yield* registry.getProviders : [];
    for (const [id, expiry] of attemptedSwitches) {
      if (expiry <= nowMs) attemptedSwitches.delete(id);
    }
    for (const [id, hold] of limited) {
      const limits = providers.find((p) => p.instanceId === id)?.usageLimits;
      if (
        hold.until <= nowMs ||
        (limits &&
          !limits.unavailable &&
          Date.parse(limits.checkedAt) > hold.failedAt &&
          limits.windows.some((window) => window.id === hold.windowId && window.usedPercent < 100))
      ) {
        limited.delete(id);
      }
    }
    // A sweep shares one usage snapshot. Give each login at most one continuation
    // before reading usage again, even if several instances share that login.
    const excludedInstances = new Set(limited.keys());
    let acted = false;
    for (const thread of candidates) {
      const switchCommand = preferences.fallbackToAvailableAccounts
        ? limitSwitchCommand(thread, { providers, settings: preferences, nowMs, excludedInstances })
        : null;
      if (switchCommand !== null && !attemptedSwitches.has(switchCommand.commandId)) {
        attemptedSwitches.set(switchCommand.commandId, nowMs + ACCOUNT_SWITCH_WINDOW_MS);
        excludedInstances.add(switchCommand.modelSelection.instanceId);
        acted = true;
        const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
        const source = providers.find((p) => p.instanceId === thread.modelSelection.instanceId);
        const windowId = source?.usageLimits?.windows.find(
          (window) => window.usedPercent >= 100 && Date.parse(window.resetsAt ?? "") === resetMs,
        )?.id;
        yield* threads.dispatch(switchCommand).pipe(
          Effect.provideService(AccountFallback, {
            commandId: switchCommand.commandId,
            threadSelection: thread.modelSelection,
            requestedSelection: undefined,
          }),
          Effect.tap(() =>
            Effect.sync(() => {
              excludedInstances.add(thread.modelSelection.instanceId);
              limited.set(thread.modelSelection.instanceId, {
                failedAt: DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
                until: resetMs > nowMs ? resetMs : nowMs + ACCOUNT_SWITCH_WINDOW_MS,
                windowId,
              });
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.account-switch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
        continue;
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    const accountWakeAt = preferences.fallbackToAvailableAccounts
      ? Math.min(...Array.from(limited.values(), (hold) => hold.until))
      : Infinity;
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, accountWakeAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
