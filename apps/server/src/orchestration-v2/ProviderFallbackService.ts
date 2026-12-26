import { CommandId, MessageId, type ProjectId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditOutcome,
  ProviderConsumeResetCreditResult,
  ServerProviderResetCreditOption,
  ServerProviderUsageLimits,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import {
  ThreadTakeoverError,
  type ThreadTakeoverInput,
  type ThreadTakeoverResult,
} from "@t3tools/contracts/rpc";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
  type ServerSettingsError,
} from "@t3tools/contracts/settings";
import {
  effectiveProviderFallbackPolicy,
  evaluateFallbackPlan,
  isDeviceOverrideActive,
  providerUnavailableReason,
  sameModelTarget,
  type FallbackPlanEvaluation,
} from "@t3tools/shared/providerFallback";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { consumeProviderResetCredit } from "../provider/consumeProviderResetCredit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  resolveProviderFallback,
  type ProviderFallbackResolution,
} from "./providerFallbackResolver.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface ProviderFallbackResetCreditSummary {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly availableCount: number;
  readonly nextExpiresAt: string | undefined;
  readonly options: ReadonlyArray<ServerProviderResetCreditOption>;
}

export interface ProviderFallbackStatusSnapshot {
  readonly policy: ProviderFallbackPolicy;
  readonly source: "device" | "service";
  readonly deviceId: string | null;
  readonly globalPolicy: ProviderFallbackPolicy;
  readonly deviceOverrides: Readonly<Record<string, ProviderFallbackPolicy>>;
  readonly evaluation: FallbackPlanEvaluation;
  readonly providersWithResetCredits: ReadonlyArray<ProviderFallbackResetCreditSummary>;
}

export type AutoTakeoverResolution = ProviderFallbackResolution;

export interface ProviderFallbackServiceShape {
  readonly getStatus: (input?: {
    readonly deviceId?: string | null;
    readonly projectId?: ProjectId | null;
    readonly currentSelection?: ModelSelection | null;
  }) => Effect.Effect<ProviderFallbackStatusSnapshot>;

  readonly updatePolicy: (input: {
    readonly deviceId?: string | null;
    readonly policy: ProviderFallbackPolicy | null;
  }) => Effect.Effect<
    {
      readonly policy: ProviderFallbackPolicy;
      readonly source: "device" | "service";
      readonly globalPolicy: ProviderFallbackPolicy;
      readonly deviceOverrides: Readonly<Record<string, ProviderFallbackPolicy>>;
    },
    ServerSettingsError
  >;

  readonly claimResetCredit: (input: ProviderConsumeResetCreditInput) => Effect.Effect<
    ProviderConsumeResetCreditResult & {
      readonly refreshedLimits?: ServerProviderUsageLimits;
    },
    ProviderSetupError | UsageLimitSourceError
  >;

  readonly resolveAutoTakeover: (input: {
    readonly currentSelection: ModelSelection;
    readonly projectId?: ProjectId | null;
    readonly deviceId?: string | null;
    readonly confirmedLimit: boolean;
    readonly excludeSelections?: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>;
    readonly allowAutoRedeem?: boolean;
    readonly forceSwitch?: boolean;
  }) => Effect.Effect<AutoTakeoverResolution>;

  readonly takeoverThread: (
    input: ThreadTakeoverInput & {
      readonly createdBy?: "user" | "agent";
      readonly creationSource?: "web" | "mobile" | "mcp" | "server";
      readonly commandId?: CommandId;
    },
  ) => Effect.Effect<ThreadTakeoverResult, ThreadTakeoverError>;
}

export class ProviderFallbackService extends Context.Service<
  ProviderFallbackService,
  ProviderFallbackServiceShape
>()("t3/orchestration-v2/ProviderFallbackService") {}

function collectFailedChainSelections(
  runs: ReadonlyArray<{
    readonly id: RunId;
    readonly status: string;
    readonly modelSelection: ModelSelection;
    readonly usageLimitContinuationOfRunId?: RunId | undefined;
    readonly manualContinuationOfRunId?: RunId | undefined;
  }>,
  latestRunId: RunId | undefined,
): ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">> {
  if (!latestRunId) return [];
  const byId = new Map(runs.map((run) => [run.id, run]));
  const excluded: Array<Pick<ModelSelection, "instanceId" | "model">> = [];
  const visited = new Set<string>();
  let cursor: RunId | undefined = latestRunId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const run = byId.get(cursor);
    if (!run || run.status !== "failed") break;
    excluded.push(run.modelSelection);
    cursor = run.usageLimitContinuationOfRunId ?? run.manualContinuationOfRunId;
  }
  return excluded;
}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const usageLimitSourcesOption = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const readUsageLimitSources = Effect.fn("ProviderFallbackService.readUsageLimitSources")(
    function* () {
      if (Option.isNone(usageLimitSourcesOption)) return undefined;
      return yield* usageLimitSourcesOption.value.current.pipe(
        Effect.orElseSucceed(() => undefined),
      );
    },
  );

  const claimResetCredit: ProviderFallbackServiceShape["claimResetCredit"] = Effect.fn(
    "ProviderFallbackService.claimResetCredit",
  )(function* (input) {
    return yield* consumeProviderResetCredit(input).pipe(
      Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, providerInstances),
      Effect.provideService(ProviderRegistry.ProviderRegistry, providerRegistry),
      Option.isSome(usageLimitSourcesOption)
        ? Effect.provideService(UsageLimitSources.UsageLimitSources, usageLimitSourcesOption.value)
        : (effect) => effect,
    );
  });

  const getStatus: ProviderFallbackServiceShape["getStatus"] = Effect.fn(
    "ProviderFallbackService.getStatus",
  )(function* (input) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* readUsageLimitSources();
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const deviceKey = input?.deviceId?.trim() || null;
    const hasOverride = isDeviceOverrideActive(settings, deviceKey);
    const policy = effectiveProviderFallbackPolicy(settings, deviceKey);
    const evaluation = evaluateFallbackPlan({
      policy,
      providers,
      usageLimitSources: sources,
      currentSelection: input?.currentSelection ?? null,
      now,
      settings,
      projectId: input?.projectId ?? null,
      forceSwitch: true,
    });
    const providersWithResetCredits = providers.flatMap((provider) => {
      const credits = provider.usageLimits?.resetCredits;
      if (!provider.enabled || !credits || credits.availableCount <= 0) return [];
      return [
        {
          instanceId: provider.instanceId,
          displayName: provider.displayName ?? provider.instanceId,
          availableCount: credits.availableCount,
          nextExpiresAt: credits.nextExpiresAt,
          options: credits.options ?? [],
        },
      ];
    });
    return {
      policy,
      source: hasOverride ? "device" : "service",
      deviceId: deviceKey,
      globalPolicy: settings.providerFallback,
      deviceOverrides: settings.providerFallbackByDevice,
      evaluation,
      providersWithResetCredits,
    };
  });

  const updatePolicy: ProviderFallbackServiceShape["updatePolicy"] = Effect.fn(
    "ProviderFallbackService.updatePolicy",
  )(function* (input) {
    const deviceKey = input.deviceId?.trim() || null;
    const patch =
      deviceKey !== null
        ? { providerFallbackByDevice: { [deviceKey]: input.policy } }
        : { providerFallback: input.policy ?? DEFAULT_PROVIDER_FALLBACK_POLICY };
    const updated = yield* settingsService.updateSettings(patch);
    const hasOverride = isDeviceOverrideActive(updated, deviceKey);
    return {
      policy: effectiveProviderFallbackPolicy(updated, deviceKey),
      source: hasOverride ? "device" : "service",
      globalPolicy: updated.providerFallback,
      deviceOverrides: updated.providerFallbackByDevice,
    };
  });

  const resolveAutoTakeover: ProviderFallbackServiceShape["resolveAutoTakeover"] = Effect.fn(
    "ProviderFallbackService.resolveAutoTakeover",
  )(function* (input) {
    return yield* resolveProviderFallback(input).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
      Effect.provideService(ProviderRegistry.ProviderRegistry, providerRegistry),
      Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, providerInstances),
      Option.isSome(usageLimitSourcesOption)
        ? Effect.provideService(UsageLimitSources.UsageLimitSources, usageLimitSourcesOption.value)
        : (effect) => effect,
    );
  });

  const takeoverThread: ProviderFallbackServiceShape["takeoverThread"] = Effect.fn(
    "ProviderFallbackService.takeoverThread",
  )(function* (input) {
    const projection = yield* orchestrator.getThreadProjection(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadTakeoverError({
            threadId: input.threadId,
            detail: `Could not load thread: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* new ThreadTakeoverError({
        threadId: input.threadId,
        detail: "Cannot take over an archived or deleted thread.",
      });
    }
    if (projection.runtimeRequests.some((request) => request.status === "pending")) {
      return yield* new ThreadTakeoverError({
        threadId: input.threadId,
        detail: "Answer or dismiss the pending request before taking over this thread.",
      });
    }

    const previousSelection = projection.thread.modelSelection;
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ThreadTakeoverError({
            threadId: input.threadId,
            detail: `Could not read server settings: ${cause.message}`,
          }),
      ),
    );
    const providers = yield* providerRegistry.getProviders;
    const latestRun = projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
    const activeRun = projection.runs.find(
      (run) =>
        run.status === "running" ||
        run.status === "waiting" ||
        run.status === "starting" ||
        run.status === "preparing",
    );

    let nextSelection: ModelSelection;
    let action: ThreadTakeoverResult["action"];
    let resetCreditOutcome: ProviderConsumeResetCreditOutcome | undefined;
    let note: string | undefined;

    if (input.modelSelection !== undefined) {
      const targetProvider = providers.find(
        (entry) => entry.instanceId === input.modelSelection?.instanceId,
      );
      const unavailable = providerUnavailableReason(
        targetProvider,
        settings,
        projection.thread.projectId,
      );
      if (unavailable !== null) {
        return yield* new ThreadTakeoverError({
          threadId: input.threadId,
          detail: `Target model is unavailable: ${unavailable}.`,
        });
      }
      nextSelection = input.modelSelection;
      action = sameModelTarget(nextSelection, previousSelection) ? "resumed" : "switched";
    } else {
      const excludeSelections = collectFailedChainSelections(projection.runs, latestRun?.id);
      const resolution = yield* resolveAutoTakeover({
        currentSelection: previousSelection,
        projectId: projection.thread.projectId,
        deviceId: input.deviceId ?? null,
        confirmedLimit: true,
        excludeSelections,
        allowAutoRedeem: input.allowAutoRedeem ?? true,
        forceSwitch: true,
      });
      if (resolution.action === "none") {
        return yield* new ThreadTakeoverError({
          threadId: input.threadId,
          detail: resolution.reason,
        });
      }
      if (resolution.action === "redeemed") {
        nextSelection = resolution.selection;
        action = "redeemed";
        resetCreditOutcome = resolution.resetCreditOutcome;
        note = "Redeemed reset credit and continued on the current provider.";
      } else {
        nextSelection = resolution.selection;
        action = "switched";
        note = `Switched from ${previousSelection.instanceId}/${previousSelection.model} to ${nextSelection.instanceId}/${nextSelection.model}.`;
      }
    }

    const commandId = input.commandId ?? CommandId.make(`takeover:${yield* random.uuidV4()}`);
    const messageId = MessageId.make(`takeover:${yield* random.uuidV4()}`);
    const text =
      input.message?.trim() ||
      (action === "redeemed"
        ? "Usage limit reset credit redeemed. Continue where you left off."
        : "Continue where you left off.");

    const latestRunUsageLimitFailed =
      latestRun?.status === "failed" &&
      projection.turnItems.some(
        (item) =>
          item.runId === latestRun.id &&
          item.type === "error" &&
          item.status === "failed" &&
          item.failure?.class === "usage_limit",
      );
    const canContinueLatest =
      !activeRun &&
      latestRun !== undefined &&
      (latestRun.status === "interrupted" || latestRunUsageLimitFailed);

    const dispatchCommand = activeRun
      ? {
          type: "message.dispatch" as const,
          commandId,
          messageId,
          threadId: input.threadId,
          text,
          attachments: [],
          modelSelection: nextSelection,
          useProviderFallback: true as const,
          ...(input.deviceId ? { fallbackDeviceId: input.deviceId } : {}),
          deliveryIntent: "restart" as const,
          dispatchMode: { type: "restart_active" as const, targetRunId: activeRun.id },
          createdBy: input.createdBy ?? "user",
          creationSource: input.creationSource ?? "web",
        }
      : {
          type: "message.dispatch" as const,
          commandId,
          messageId,
          threadId: input.threadId,
          text,
          attachments: [],
          modelSelection: nextSelection,
          useProviderFallback: true as const,
          ...(input.deviceId ? { fallbackDeviceId: input.deviceId } : {}),
          ...(canContinueLatest ? { manualContinuationOfRunId: latestRun.id } : {}),
          dispatchMode: { type: "start_immediately" as const },
          createdBy: input.createdBy ?? "user",
          creationSource: input.creationSource ?? "web",
        };

    yield* threads.dispatch(dispatchCommand).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadTakeoverError({
            threadId: input.threadId,
            detail: `Could not dispatch takeover: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
    );

    return {
      threadId: input.threadId,
      action,
      previousModelSelection: previousSelection,
      modelSelection: nextSelection,
      ...(resetCreditOutcome !== undefined ? { resetCreditOutcome } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  });

  return {
    getStatus,
    updatePolicy,
    claimResetCredit,
    resolveAutoTakeover,
    takeoverThread,
  } satisfies ProviderFallbackServiceShape;
});

export const layer = Layer.effect(ProviderFallbackService, make);
