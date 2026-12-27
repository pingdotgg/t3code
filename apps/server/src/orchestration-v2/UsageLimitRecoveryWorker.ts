import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { routineSpan } from "@t3tools/shared/observability";
import {
  effectiveProviderFallbackPolicy,
  hasFreshQuotaRecovery,
  modelQuotaStatus,
} from "@t3tools/shared/providerFallback";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderFallbackService from "./ProviderFallbackService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const MAX_REMEMBERED_ATTEMPTS = 512;

function rememberAttempt(seen: Set<string>, key: string) {
  if (seen.size >= MAX_REMEMBERED_ATTEMPTS) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(key);
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const usageLimitSourcesOption = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const fallbackOption = yield* Effect.serviceOption(
    ProviderFallbackService.ProviderFallbackService,
  );
  const database = yield* Effect.serviceOption(SqlClient.SqlClient);
  const due = DueHint.make();
  // Prevents re-triggering automatic takeover or reset credit redemption on the same run.
  const attemptedRuns = new Set<string>();

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (Option.isSome(providerRegistryOption)) {
    yield* forkParked(
      Stream.runForEach(providerRegistryOption.value.streamChanges, () => due.invalidate),
    );
  }
  if (Option.isSome(usageLimitSourcesOption)) {
    yield* forkParked(
      Stream.runForEach(usageLimitSourcesOption.value.streamChanges, () => due.invalidate),
    );
  }

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const policy = preferences.providerFallback;
    // An issue automation opts its own root thread into fallback. Its selected device
    // can have different providers, thresholds and reset credits from the host default.
    const automations = new Map<string, string | null>();
    const optedOut = new Set<string>();
    if (Option.isSome(database) && Option.isSome(fallbackOption)) {
      const rows = yield* database.value<{
        threadId: string;
        deviceId: string | null;
        enabled: number;
      }>`
        SELECT json_extract(snapshot,'$.threadId') AS threadId,
               json_extract(rule,'$.modelPolicy.deviceId') AS deviceId,
               json_extract(rule,'$.modelPolicy.useProviderFallbackTiers') AS enabled
        FROM issue_autofix_runs WHERE next_check IS NOT NULL AND status!='queued'`;
      for (const row of rows) {
        if (row.enabled) automations.set(row.threadId, row.deviceId);
        else optedOut.add(row.threadId);
      }
    }
    const fallbackEnabled =
      Option.isSome(fallbackOption) && (policy.enabled || automations.size > 0);

    const providers = Option.isSome(providerRegistryOption)
      ? yield* providerRegistryOption.value.getProviders.pipe(
          Effect.orElseSucceed(() => [] as const),
        )
      : [];
    const usageSources = Option.isSome(usageLimitSourcesOption)
      ? yield* usageLimitSourcesOption.value.current.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const providersById = new Map(providers.map((provider) => [provider.instanceId, provider]));

    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(fallbackEnabled ? { includeFallbackCandidates: true } : {}),
    });
    let acted = false;
    for (const thread of candidates) {
      const deviceId = automations.get(thread.id);
      const threadPolicy = effectiveProviderFallbackPolicy(preferences, deviceId);
      // 1. Quota-reset-based early recovery: resume immediately when fresh quota shows recovery.
      const autoResumeEnabled =
        preferences.autoResumeLimitedThreads ||
        (thread.limitRecovery?.autoResume === true &&
          (thread.limitRecovery.runId === thread.latestRunId ||
            thread.limitRecovery.runId === thread.refusedContinuationOfRunId));
      const threadProvider = providersById.get(thread.providerInstanceId);
      const runEndedIso = thread.latestRunCompletedAt
        ? DateTime.formatIso(thread.latestRunCompletedAt)
        : thread.latestRunRequestedAt
          ? DateTime.formatIso(thread.latestRunRequestedAt)
          : null;
      const quota = threadProvider
        ? modelQuotaStatus(threadProvider, thread.latestRunModel, nowMs, usageSources)
        : null;
      const minReturnPercent = threadPolicy.enabled ? threadPolicy.minimumTargetPercent : 1;
      const snoozed =
        thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs;

      if (
        autoResumeEnabled &&
        !snoozed &&
        thread.latestRunId &&
        quota !== null &&
        hasFreshQuotaRecovery(quota, runEndedIso, minReturnPercent)
      ) {
        const key = `quota-resume:${thread.id}:${thread.latestRunId}`;
        if (!attemptedRuns.has(key)) {
          rememberAttempt(attemptedRuns, key);
          acted = true;
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`limit-quota-resume:${thread.id}:${thread.latestRunId}`),
              messageId: MessageId.make(`limit-quota-resume:${thread.id}:${thread.latestRunId}`),
              threadId: thread.id,
              usageLimitContinuationOfRunId: thread.latestRunId,
              usageLimitQuotaRecovered: true,
              text: "Usage quota has reset. Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.quota-resume-failed", {
                  threadId: thread.id,
                  cause,
                }),
              ),
            );
          continue;
        }
      }

      // 2. Automatic fallback takeover on confirmed usage_limit failure (subagents, or all if opted in).
      const eligibleForAutoFallback =
        fallbackEnabled &&
        thread.latestRunId !== null &&
        threadPolicy.enabled &&
        !optedOut.has(thread.id) &&
        (deviceId !== undefined || thread.isSubagent === true || threadPolicy.includeMainThreads);
      if (eligibleForAutoFallback && Option.isSome(fallbackOption) && thread.latestRunId) {
        const attemptKey = `fallback-limit:${thread.id}:${thread.latestRunId}`;
        if (!attemptedRuns.has(attemptKey)) {
          const currentSelection = thread.modelSelection ?? {
            instanceId: thread.providerInstanceId,
            model: thread.latestRunModel,
          };
          const excludeSelections = yield* orchestrator.getThreadRecords(thread.id, ["runs"]).pipe(
            Effect.map(({ runs }) => {
              const byId = new Map(runs.map((run) => [run.id, run]));
              const seen = new Set<string>();
              const excluded: Array<{
                readonly instanceId: typeof currentSelection.instanceId;
                readonly model: string;
              }> = [];
              let cursor: typeof thread.latestRunId | undefined = thread.latestRunId ?? undefined;
              while (cursor && !seen.has(cursor)) {
                seen.add(cursor);
                const run = byId.get(cursor);
                if (!run || run.status !== "failed") break;
                excluded.push(run.modelSelection);
                cursor =
                  run.usageLimitContinuationOfRunId ?? run.manualContinuationOfRunId ?? undefined;
              }
              return excluded;
            }),
            Effect.orElseSucceed(() => [currentSelection]),
          );
          const resolution = yield* fallbackOption.value
            .resolveAutoTakeover({
              currentSelection,
              projectId: thread.projectId ?? null,
              deviceId: deviceId ?? null,
              confirmedLimit: true,
              excludeSelections,
              allowAutoRedeem: true,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.fallback-resolve-failed", {
                  threadId: thread.id,
                  cause,
                }).pipe(Effect.as({ action: "none" as const, reason: "resolve failed" })),
              ),
            );
          if (resolution.action === "redeemed" || resolution.action === "switch") {
            rememberAttempt(attemptedRuns, attemptKey);
            acted = true;
            const commandId = CommandId.make(`fallback-limit:${thread.id}:${thread.latestRunId}`);
            const messageId = MessageId.make(`fallback-limit:${thread.id}:${thread.latestRunId}`);
            yield* threads
              .dispatch({
                type: "message.dispatch",
                commandId,
                messageId,
                threadId: thread.id,
                usageLimitContinuationOfRunId: thread.latestRunId,
                usageLimitQuotaRecovered: true,
                useProviderFallback: true,
                modelSelection: resolution.selection,
                text:
                  resolution.action === "redeemed"
                    ? "Usage limit reset credit redeemed. Continue where you left off."
                    : "Switched to fallback provider after reaching the usage limit. Continue where you left off.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "server",
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.limit-recovery.fallback-dispatch-failed", {
                    threadId: thread.id,
                    cause,
                  }),
                ),
              );
            continue;
          }
        }
      }

      // 3. Time-based arming and resumption (existing behavior).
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

    // 4. Proactive low-quota takeover for active subagents (or main threads when opted in).
    if (
      fallbackEnabled &&
      (policy.switchBelowPercent > 0 || automations.size > 0) &&
      Option.isSome(fallbackOption)
    ) {
      const activeCandidates = yield* projections
        .getActiveFallbackCandidates({
          includeMainThreads: policy.includeMainThreads || automations.size > 0,
        })
        .pipe(Effect.orElseSucceed(() => [] as const));
      for (const active of activeCandidates) {
        const deviceId = automations.get(active.id);
        const activePolicy = effectiveProviderFallbackPolicy(preferences, deviceId);
        if (
          optedOut.has(active.id) ||
          !activePolicy.enabled ||
          (!active.isSubagent && !activePolicy.includeMainThreads && deviceId === undefined)
        )
          continue;
        const provider = providersById.get(active.modelSelection.instanceId);
        const quota = modelQuotaStatus(provider, active.modelSelection.model, nowMs, usageSources);
        if (
          !quota.reliable ||
          quota.remainingPercent === null ||
          quota.remainingPercent >= activePolicy.switchBelowPercent
        ) {
          continue;
        }
        const attemptKey = `fallback-low-quota:${active.id}:${active.activeRunId}`;
        if (attemptedRuns.has(attemptKey)) continue;
        rememberAttempt(attemptedRuns, attemptKey);
        const resolution = yield* fallbackOption.value
          .resolveAutoTakeover({
            currentSelection: active.modelSelection,
            projectId: active.projectId,
            deviceId: deviceId ?? null,
            confirmedLimit: false,
            allowAutoRedeem: true,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.low-quota-resolve-failed", {
                threadId: active.id,
                cause,
              }).pipe(Effect.as({ action: "none" as const, reason: "resolve failed" })),
            ),
          );
        if (resolution.action === "redeemed") {
          acted = true;
          continue;
        }
        if (resolution.action === "switch") {
          acted = true;
          const commandId = CommandId.make(attemptKey);
          const messageId = MessageId.make(attemptKey);
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              messageId,
              threadId: active.id,
              modelSelection: resolution.selection,
              useProviderFallback: true,
              deliveryIntent: "restart",
              dispatchMode: { type: "restart_active", targetRunId: active.activeRunId },
              text: `Switched to fallback provider because the previous provider dropped to ${Math.round(quota.remainingPercent)}% remaining quota. Continue where you left off.`,
              attachments: [],
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.low-quota-dispatch-failed", {
                  threadId: active.id,
                  cause,
                }),
              ),
            );
        }
      }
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
