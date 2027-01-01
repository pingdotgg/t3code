import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { availableAccountSelection, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { explicitlyRequested } from "./LimitRecoveryRequest.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Only limits hit this recently move accounts, so turning the setting on never wakes old threads.
const ACCOUNT_SWITCH_WINDOW_MS = 10 * 60 * 1000;

/** A recent failure proves the thread's account ran out, whatever model it picks now. */
function justRanOut(thread: ProjectionStore.LimitRecoveryRow, nowMs: number) {
  return (
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.pendingRuntimeRequest === null &&
    nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <
      ACCOUNT_SWITCH_WINDOW_MS &&
    (thread.usageLimitResetAt == null || Date.parse(thread.usageLimitResetAt) > nowMs)
  );
}

/** The user chose to resume this run at its reset, also when a retry of it was refused. */
function waitsForChosenReset(thread: ProjectionStore.LimitRecoveryRow) {
  const recovery = thread.limitRecovery;
  return (
    recovery?.autoResume === true &&
    (recovery.runId === thread.latestRunId ||
      recovery.runId === thread.refusedContinuationOfRunId) &&
    explicitlyRequested(recovery)
  );
}

function canSwitchAccount(thread: ProjectionStore.LimitRecoveryRow, nowMs: number) {
  // A model picked since the failure is no longer the run being continued.
  // A workflow retries its own steps.
  return (
    !thread.lineage.workflowStep &&
    !waitsForChosenReset(thread) &&
    thread.latestRunModel === thread.modelSelection.model &&
    (thread.snoozedUntil == null || DateTime.toEpochMillis(thread.snoozedUntil) <= nowMs) &&
    justRanOut(thread, nowMs)
  );
}

/** Keep a recent failure open for a possible switch only while a same-model account might recover. */
export function hasPotentialSameModelAccount(
  thread: ProjectionStore.LimitRecoveryRow,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettingsValue,
  nowMs: number,
): boolean {
  const source = providers.find(
    (provider) => provider.instanceId === thread.modelSelection.instanceId,
  );
  if (!source) return true;
  const selectedModel = thread.modelSelection.model;
  const matchesModel = (model: ServerProvider["models"][number], id: string) =>
    model.slug === id || model.aliases?.includes(id) === true;
  const sourceModel =
    source.models.find((model) => matchesModel(model, selectedModel))?.slug ?? selectedModel;
  return providers.some((provider) => {
    const model = provider.models.find((item) => matchesModel(item, sourceModel));
    return (
      model !== undefined &&
      provider.instanceId !== source.instanceId &&
      provider.driver === source.driver &&
      provider.enabled &&
      resolveProjectProviderInstanceEnabled(settings, thread.projectId, provider.instanceId) &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      !exhaustedUsageWindow(provider, nowMs, model.slug)
    );
  });
}

/** Continues a thread that just hit a usage limit on another account with usage left. */
export function limitSwitchCommand(
  thread: ProjectionStore.LimitRecoveryRow,
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: ServerSettingsValue;
    readonly nowMs: number;
    readonly excludedInstances: ReadonlySet<ProviderInstanceId>;
  },
) {
  if (!thread.latestRunId || !canSwitchAccount(thread, input.nowMs)) return null;
  const next = availableAccountSelection({
    selection: thread.modelSelection,
    providers: input.providers,
    excludedInstances: input.excludedInstances,
    sameModelOnly: true,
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
    createdBy: "agent",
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
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  // A stale snapshot must not bounce a continuation straight back to the failed login.
  const limited = new Map<ProviderInstanceId, number>();
  // A rejected switch is not retried every tick; the thread falls back to waiting for the reset.
  const attemptedSwitches = new Map<string, number>();
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const switchAccounts = preferences.fallbackToAvailableAccounts && Option.isSome(registry);
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(switchAccounts
        ? { switchAccountsSince: DateTime.makeUnsafe(nowMs - ACCOUNT_SWITCH_WINDOW_MS) }
        : {}),
    });
    const providers =
      switchAccounts && candidates.length > 0 ? yield* registry.value.getProviders : [];
    for (const map of [attemptedSwitches, limited]) {
      for (const [id, expiry] of map) if (expiry <= nowMs) map.delete(id);
    }
    // A sweep shares one usage snapshot. Give each login at most one continuation
    // before reading usage again, even if several instances share that login.
    const excludedInstances = new Set(limited.keys());
    // Another candidate's account just ran out too, even if the snapshot has not caught up.
    for (const thread of switchAccounts ? candidates : []) {
      if (justRanOut(thread, nowMs)) excludedInstances.add(thread.modelSelection.instanceId);
    }
    let acted = false;
    for (const thread of candidates) {
      const switchCommand = switchAccounts
        ? limitSwitchCommand(thread, { providers, settings: preferences, nowMs, excludedInstances })
        : null;
      if (
        switchCommand !== null &&
        !attemptedSwitches.has(switchCommand.commandId) &&
        // An earlier dispatch in this sweep can outlast the window or the reset.
        canSwitchAccount(thread, DateTime.toEpochMillis(yield* DateTime.now))
      ) {
        attemptedSwitches.set(switchCommand.commandId, nowMs + ACCOUNT_SWITCH_WINDOW_MS);
        excludedInstances.add(switchCommand.modelSelection.instanceId);
        acted = true;
        const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
        yield* threads.dispatch(switchCommand).pipe(
          Effect.provideService(AccountFallback, {
            commandId: switchCommand.commandId,
            threadSelection: thread.modelSelection,
            requestedSelection: undefined,
          }),
          Effect.tap(() =>
            Effect.sync(() => {
              limited.set(
                thread.modelSelection.instanceId,
                resetMs > nowMs
                  ? resetMs
                  : DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) +
                      ACCOUNT_SWITCH_WINDOW_MS,
              );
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
      // A busy login or a missing usage report can clear on the next sweep. Arming
      // now could snooze the thread past its entire switching window.
      if (
        switchAccounts &&
        switchCommand === null &&
        canSwitchAccount(thread, nowMs) &&
        hasPotentialSameModelAccount(thread, providers, preferences, nowMs)
      ) {
        acted = true;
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
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
