import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpFailure,
  type OrchestratorMcpOfferedResetCredit,
  type OrchestratorMcpProviderFallbackPolicyResult,
  type OrchestratorMcpProviderResetCredits,
  type OrchestratorMcpProviderUsageLimitEntry,
  type OrchestratorMcpUsageLimitSource,
  type OrchestratorMcpUsageLimitWindow,
} from "@t3tools/contracts/orchestratorMcp";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  ProviderFallbackPolicy,
  type ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts/settings";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { instanceHubs, remainingPercent } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { isActiveRun } from "../../../orchestration-v2/CommandPolicy.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { consumeProviderResetCredit } from "../../../provider/consumeProviderResetCredit.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { assertSameLink, callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  modelCatalogSwitchedByOptions,
  requireAdvertisedModel,
  validateModelOptions,
} from "../../OrchestratorMcpService.ts";
import {
  assertSendableThread,
  assertTargetWithinLimits,
  type Caller,
  dispatchFailure,
  newCommandId,
  readCaller,
  unavailable,
} from "../../threadAccess.ts";
import { ProviderFallbackToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const decodeProviderFallbackPolicy = Schema.decodeUnknownEffect(ProviderFallbackPolicy);

const assertSameEnvironment = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  }
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});

// Enforces local full-access without linked-environment elevation (including full-access peer links).
const assertLocalPrivilegedCaller = Effect.fn(
  "ProviderFallbackToolkit.assertLocalPrivilegedCaller",
)(function* (caller: Caller, action: string) {
  const settings = yield* Settings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  if (
    callerLinkOrigin(caller) !== undefined ||
    (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access" ||
    (settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access") !== "full-access" ||
    (yield* environment.getEnvironmentId) !== caller.scope.environmentId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${action} requires a local full-access caller on this environment.`,
    });
  }
});

const settingsWriteFailure = (error: ServerSettingsError): OrchestratorMcpFailure =>
  error.operation === "write-managed-setting"
    ? new OrchestratorMcpFailure({ code: "capability_denied", message: error.message })
    : unavailable();

const policyResult = (
  settings: Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">,
  deviceId: string | undefined,
): OrchestratorMcpProviderFallbackPolicyResult => {
  const byDevice = { ...settings.providerFallbackByDevice };
  if (deviceId === undefined) {
    return {
      global: settings.providerFallback,
      byDevice,
    };
  }
  const hasOverride = Object.hasOwn(byDevice, deviceId);
  return {
    global: settings.providerFallback,
    byDevice,
    deviceId,
    effective: hasOverride ? byDevice[deviceId]! : settings.providerFallback,
    inherited: !hasOverride,
  };
};

const validateFallbackOrder = Effect.fn("ProviderFallbackToolkit.validateFallbackOrder")(function* (
  order: ReadonlyArray<ModelSelection>,
  providers: ReadonlyArray<ServerProvider>,
  callerRuntimeMode: Caller["limits"]["runtimeMode"],
) {
  const enabledIds = providers
    .filter((provider) => provider.enabled && isProviderAvailable(provider))
    .map((provider) => provider.instanceId);
  const availableHint =
    enabledIds.length === 0
      ? "No enabled providers are currently available."
      : `Available instances: ${enabledIds.join(", ")}.`;

  const normalized: Array<ModelSelection> = [];
  for (const entry of order) {
    const provider = providers.find((candidate) => candidate.instanceId === entry.instanceId);
    if (provider === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `Provider instance ${entry.instanceId} is not registered. ${availableHint}`,
      });
    }
    if (!provider.enabled) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `Provider instance ${entry.instanceId} is disabled. ${availableHint}`,
      });
    }
    if (!isProviderAvailable(provider)) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `Provider instance ${entry.instanceId} is unavailable. ${availableHint}`,
      });
    }
    const optionCatalogModel = modelCatalogSwitchedByOptions(provider, entry.model, entry.options);
    if (optionCatalogModel === undefined) {
      yield* requireAdvertisedModel(provider, entry.model);
    }
    const validatedOptions = yield* validateModelOptions(
      provider,
      entry.model,
      entry.options,
      optionCatalogModel,
    );
    yield* refuseAgentModePick({
      callerRuntimeMode,
      picked: validatedOptions,
      descriptors: providerOptionDescriptors(provider),
      held: undefined,
    });
    normalized.push({
      instanceId: entry.instanceId,
      model: entry.model,
      ...(validatedOptions === undefined ? {} : { options: [...validatedOptions] }),
    });
  }
  return normalized;
});

const sanitizeWindow = (window: ServerProviderUsageWindow): OrchestratorMcpUsageLimitWindow => ({
  id: window.id,
  kind: window.kind,
  label: window.label,
  usedPercent: window.usedPercent,
  remainingPercent: remainingPercent(window),
  ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
  ...(window.overageAllowed === undefined ? {} : { overageAllowed: window.overageAllowed }),
  ...(window.windowDurationMins === undefined
    ? {}
    : { windowDurationMins: window.windowDurationMins }),
  ...(window.modelIds === undefined ? {} : { modelIds: [...window.modelIds] }),
  ...(window.providerIds === undefined ? {} : { providerIds: [...window.providerIds] }),
});

const offeredCreditsList = (
  resetCredits: ServerProviderResetCredits | undefined,
): ReadonlyArray<OrchestratorMcpOfferedResetCredit> => {
  if (resetCredits === undefined || resetCredits.availableCount <= 0) return [];
  const options = (resetCredits.options ?? []).filter((option) => option.availableCount > 0);
  if (options.length > 0) {
    return options.map((option) => ({
      creditId: option.creditId,
      label: option.label,
      description: option.description,
      availableCount: option.availableCount,
      ...(option.expiresAt === undefined ? {} : { expiresAt: option.expiresAt }),
    }));
  }
  if (resetCredits.nextCreditId !== undefined) {
    return [
      {
        creditId: resetCredits.nextCreditId,
        availableCount: resetCredits.availableCount,
        ...(resetCredits.nextExpiresAt === undefined
          ? {}
          : { expiresAt: resetCredits.nextExpiresAt }),
      },
    ];
  }
  return [];
};

const sanitizeResetCredits = (
  resetCredits: ServerProviderResetCredits | undefined,
): OrchestratorMcpProviderResetCredits | undefined => {
  if (resetCredits === undefined) return undefined;
  const credits = offeredCreditsList(resetCredits);
  if (resetCredits.availableCount <= 0 && credits.length === 0) return undefined;
  return {
    availableCount: resetCredits.availableCount,
    ...(resetCredits.nextExpiresAt === undefined
      ? {}
      : { nextExpiresAt: resetCredits.nextExpiresAt }),
    credits: [...credits],
  };
};

const isCreditOffered = (
  resetCredits: ServerProviderResetCredits | undefined,
  creditId: string,
): boolean => offeredCreditsList(resetCredits).some((credit) => credit.creditId === creditId);

const sanitizeLimitsFields = (limits: ServerProviderUsageLimits | undefined) => {
  if (limits === undefined) {
    return { checkedAt: null, windows: [] as Array<OrchestratorMcpUsageLimitWindow> };
  }
  const resetCredits = sanitizeResetCredits(limits.resetCredits);
  return {
    checkedAt: limits.checkedAt,
    windows: limits.windows.map(sanitizeWindow),
    ...(limits.zeroSpendCap === undefined ? {} : { zeroSpendCap: limits.zeroSpendCap }),
    ...(limits.needsUsageAccess === true ? { needsUsageAccess: true as const } : {}),
    ...(limits.unavailable === undefined
      ? {}
      : {
          unavailable: {
            reason: limits.unavailable.reason,
            ...(limits.unavailable.message === undefined
              ? {}
              : { message: limits.unavailable.message }),
          },
        }),
    ...(resetCredits === undefined ? {} : { resetCredits }),
  };
};

const sanitizeProviderLimits = (
  provider: ServerProvider,
): OrchestratorMcpProviderUsageLimitEntry => ({
  instanceId: provider.instanceId,
  driver: provider.driver,
  displayName: provider.displayName ?? null,
  enabled: provider.enabled,
  available: isProviderAvailable(provider),
  ...sanitizeLimitsFields(provider.usageLimits),
});

// Strips hub origins, endpoints, emails, workspace IDs, and credential fingerprints.
const sanitizeSource = (
  source: UsageLimitSourceSnapshot,
  filterInstanceId: ServerProvider["instanceId"] | undefined,
): OrchestratorMcpUsageLimitSource => {
  if (source.kind === "http") {
    const quotaAccounts = (source.quotaAccounts ?? []).filter(
      (account) =>
        filterInstanceId === undefined || account.providerInstanceId === filterInstanceId,
    );
    return {
      sourceId: source.id,
      kind: source.kind,
      label: source.label,
      checkedAt: source.checkedAt,
      accounts: quotaAccounts.map((account) => ({
        accountId: account.id,
        label: account.label,
        ...(account.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: account.providerInstanceId }),
        windows: account.windows.map((window) => ({
          id: window.id,
          kind: window.kind,
          label: window.label,
          usedPercent: window.usedPercent,
          remainingPercent: remainingPercent(window),
          ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
        })),
      })),
      ...(source.error === undefined ? {} : { error: source.error }),
    };
  }
  return {
    sourceId: source.id,
    kind: source.kind,
    label: source.label,
    checkedAt: source.checkedAt,
    accounts: source.accounts.map((account) => {
      const { checkedAt, ...rest } = sanitizeLimitsFields(account.usageLimits);
      return {
        accountId: account.id,
        driver: account.driver,
        ...(account.models === undefined ? {} : { models: [...account.models] }),
        ...(checkedAt === null ? {} : { checkedAt }),
        ...rest,
      };
    }),
    ...(source.error === undefined ? {} : { error: source.error }),
  };
};

const redeemResetCredit = Effect.fn("ProviderFallbackToolkit.redeemResetCredit")(function* (
  input: ProviderConsumeResetCreditInput,
) {
  return yield* consumeProviderResetCredit(input).pipe(
    Effect.catchTags({
      ProviderSetupError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: error.detail.includes("does not bank reset credits")
              ? "invalid_request"
              : error.detail.includes("disabled") || error.detail.includes("not found")
                ? "provider_unavailable"
                : "orchestration_error",
            message: error.detail,
          }),
        ),
      UsageLimitSourceError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
    }),
  );
});

const encodeResumeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const stableFallbackResumeIds = Effect.fn("ProviderFallbackToolkit.stableFallbackResumeIds")(
  function* (namespace: string, taskId: string, clientRequestId: string | undefined) {
    if (clientRequestId === undefined) {
      const commandId = yield* newCommandId();
      const random = yield* SecureRandom.SecureRandom;
      return {
        commandId,
        messageId: MessageId.make(`msg:fallback-resume:${yield* random.uuidV4()}`),
      };
    }
    const crypto = yield* Digest.Digest;
    const bytes = new TextEncoder().encode(
      encodeResumeKey([namespace, "task-resume-fallback", taskId, clientRequestId]),
    );
    const digest = Hex.encode(
      yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable)),
    );
    return {
      commandId: CommandId.make(`mcp:fallback-resume:${digest}`),
      messageId: MessageId.make(`msg:fallback-resume:${digest}`),
    };
  },
);

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

const findDispatchedRun = (
  storedEvents: ReadonlyArray<{
    readonly event: { readonly type: string; readonly payload: unknown };
  }>,
  messageId: MessageId,
): OrchestrationV2Run | undefined => {
  for (let index = storedEvents.length - 1; index >= 0; index -= 1) {
    const event = storedEvents[index]?.event;
    if (event?.type === "run.created" || event?.type === "run.updated") {
      const run = event.payload as OrchestrationV2Run;
      if (run.userMessageId === messageId) return run;
    }
  }
  return undefined;
};

const handlers = {
  t3_provider_fallback_read: McpToolAccess.reads(({ deviceId }) =>
    Effect.gen(function* () {
      const { settings } = yield* assertSameEnvironment;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return policyResult(current, deviceId);
    }),
  ),

  t3_provider_fallback_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const hasPolicyField =
        input.enabled !== undefined ||
        input.order !== undefined ||
        input.switchBelowPercent !== undefined ||
        input.minimumTargetPercent !== undefined ||
        input.autoRedeem !== undefined ||
        input.includeMainThreads !== undefined;

      if (input.clear === true) {
        if (input.deviceId === undefined) {
          return yield* invalid("`clear: true` requires `deviceId`.");
        }
        if (hasPolicyField) {
          return yield* invalid("Do not combine `clear: true` with policy fields.");
        }
      } else if (!hasPolicyField) {
        return yield* invalid(
          "Give at least one policy field to update, or `deviceId` with `clear: true`.",
        );
      }

      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

      const update = Effect.gen(function* () {
        const caller = yield* check;
        yield* assertLocalPrivilegedCaller(caller, "Changing provider fallback settings");
        const { settings } = yield* assertSameEnvironment;
        const managedPath =
          input.deviceId === undefined ? "providerFallback" : "providerFallbackByDevice";
        if (isManagedSettingPath(settings.managedPolicy, managedPath)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `${managedPath} is managed by your organization and cannot be changed.`,
          });
        }
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));

        if (input.clear === true && input.deviceId !== undefined) {
          const saved = yield* settings
            .updateSettings({ providerFallbackByDevice: { [input.deviceId]: null } })
            .pipe(Effect.mapError(settingsWriteFailure));
          return policyResult(saved, input.deviceId);
        }

        const validatedOrder =
          input.order === undefined
            ? undefined
            : yield* validateFallbackOrder(
                input.order,
                yield* providerRegistry.getProviders,
                caller.limits.runtimeMode,
              );

        const base =
          input.deviceId === undefined
            ? current.providerFallback
            : Object.hasOwn(current.providerFallbackByDevice, input.deviceId)
              ? current.providerFallbackByDevice[input.deviceId]!
              : current.providerFallback;

        const nextCandidate = {
          enabled: input.enabled ?? base.enabled,
          order: validatedOrder ?? base.order,
          switchBelowPercent: input.switchBelowPercent ?? base.switchBelowPercent,
          minimumTargetPercent: input.minimumTargetPercent ?? base.minimumTargetPercent,
          autoRedeem: input.autoRedeem ?? base.autoRedeem,
          includeMainThreads: input.includeMainThreads ?? base.includeMainThreads,
        };
        const nextPolicy = yield* decodeProviderFallbackPolicy(nextCandidate).pipe(
          Effect.mapError(() =>
            invalid(
              "Invalid provider fallback policy values. Check order uniqueness and 0-100 thresholds.",
            ),
          ),
        );

        const saved = yield* settings
          .updateSettings(
            input.deviceId === undefined
              ? { providerFallback: nextPolicy }
              : { providerFallbackByDevice: { [input.deviceId]: nextPolicy } },
          )
          .pipe(Effect.mapError(settingsWriteFailure));
        return policyResult(saved, input.deviceId);
      });

      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),

  t3_provider_usage_limits: McpToolAccess.reads(({ instanceId, refresh }) =>
    Effect.gen(function* () {
      yield* assertSameEnvironment;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;

      if (refresh === true) {
        yield* providerRegistry.refreshUsageLimits(instanceId, { fresh: true });
        yield* usageLimitSources.refresh;
      }

      const allProviders = yield* providerRegistry.getProviders;
      const allSources = yield* usageLimitSources.current;

      if (instanceId !== undefined) {
        const provider = allProviders.find((candidate) => candidate.instanceId === instanceId);
        if (provider === undefined) {
          const known = allProviders
            .filter((candidate) => candidate.enabled)
            .map((candidate) => candidate.instanceId);
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: `Provider instance ${instanceId} is not registered.${
              known.length === 0 ? "" : ` Enabled instances: ${known.join(", ")}.`
            }`,
          });
        }
        const hubs = new Set(instanceHubs(provider, allSources).map((source) => source.id));
        const matchedSources = allSources
          .filter(
            (source) =>
              hubs.has(source.id) ||
              (source.kind === "http" &&
                (source.quotaAccounts ?? []).some(
                  (account) => account.providerInstanceId === instanceId,
                )),
          )
          .map((source) => sanitizeSource(source, instanceId));
        return {
          providers: [sanitizeProviderLimits(provider)],
          sources: matchedSources,
        };
      }

      return {
        providers: allProviders.filter((provider) => provider.enabled).map(sanitizeProviderLimits),
        sources: allSources.map((source) => sanitizeSource(source, undefined)),
      };
    }),
  ),

  t3_provider_reset_credit_redeem: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const hasInstance = input.instanceId !== undefined;
      const hasSource = input.sourceId !== undefined || input.accountId !== undefined;
      if (hasInstance === hasSource) {
        return yield* invalid(
          "Provide either `instanceId` alone, or both `sourceId` and `accountId`.",
        );
      }
      if (hasSource && (input.sourceId === undefined || input.accountId === undefined)) {
        return yield* invalid("Both `sourceId` and `accountId` are required for a source credit.");
      }

      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;

      const redeem = Effect.gen(function* () {
        const caller = yield* check;
        yield* assertLocalPrivilegedCaller(caller, "Redeeming a provider reset credit");
        yield* assertSameEnvironment;

        if (input.instanceId !== undefined) {
          const providers = yield* providerRegistry.getProviders;
          const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
          if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
            return yield* new OrchestratorMcpFailure({
              code: "provider_unavailable",
              message: `Provider instance ${input.instanceId} is not available.`,
            });
          }
          if (!isCreditOffered(provider.usageLimits?.resetCredits, input.creditId)) {
            return yield* invalid(
              `Reset credit ${input.creditId} is not currently offered for provider ${input.instanceId}. Call t3_provider_usage_limits to inspect offered credits.`,
            );
          }
          const result = yield* redeemResetCredit({
            instanceId: input.instanceId,
            creditId: input.creditId,
          });
          return {
            outcome: result.outcome,
            creditId: input.creditId,
            instanceId: input.instanceId,
            ...(result.warning === undefined ? {} : { warning: result.warning }),
          };
        }

        const sources = yield* usageLimitSources.current;
        const source = sources.find((candidate) => candidate.id === input.sourceId);
        const account = source?.accounts.find((candidate) => candidate.id === input.accountId);
        if (source === undefined || account === undefined) {
          return yield* invalid(
            `Usage-limit source account ${input.sourceId}:${input.accountId} was not found. Call t3_provider_usage_limits first.`,
          );
        }
        if (!isCreditOffered(account.usageLimits.resetCredits, input.creditId)) {
          return yield* invalid(
            `Reset credit ${input.creditId} is not currently offered for account ${input.accountId} on source ${input.sourceId}. Call t3_provider_usage_limits to inspect offered credits.`,
          );
        }
        const result = yield* redeemResetCredit({
          sourceId: input.sourceId!,
          accountId: input.accountId!,
          creditId: input.creditId,
        });
        return {
          outcome: result.outcome,
          creditId: input.creditId,
          sourceId: input.sourceId!,
          accountId: input.accountId!,
          ...(result.warning === undefined ? {} : { warning: result.warning }),
        };
      });

      return yield* scope.thread === undefined
        ? redeem
        : executor.withLock(scope.thread.threadId, redeem);
    }),
  ),

  task_resume_fallback: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.taskId === undefined && input.threadId === undefined) {
        return yield* invalid("Provide `taskId` or the owned subagent's `threadId`.");
      }
      const caller = yield* readCaller();
      const parentScope = yield* McpInvocationContext.requireThreadScope(
        caller.scope,
        "task_resume_fallback",
      );
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = parentScope.thread.threadId;

      const parentRecords = yield* threads
        .getThreadRecords(
          parentThreadId,
          ["subagents"],
          input.taskId === undefined ? undefined : { subagentIds: [input.taskId] },
        )
        .pipe(Effect.mapError(unavailable));

      const matchedSubagent =
        input.taskId !== undefined
          ? parentRecords.subagents.find(
              (candidate) => candidate.id === input.taskId && candidate.threadId === parentThreadId,
            )
          : parentRecords.subagents.find(
              (candidate) =>
                candidate.origin === "app_owned" &&
                candidate.threadId === parentThreadId &&
                candidate.childThreadId === input.threadId,
            );

      if (matchedSubagent === undefined) {
        if (input.threadId !== undefined) {
          const shell = yield* threads
            .getThreadShell(input.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell !== null && shell.deletedAt === null) {
            yield* assertSendableThread(shell, parentThreadId);
          }
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Thread ${input.threadId} is not an owned T3 subagent of this thread.`,
          });
        }
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${input.taskId} was not found on this thread.`,
        });
      }

      if (matchedSubagent.origin !== "app_owned") {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Subagent ${matchedSubagent.id} is run by its provider and cannot be resumed with provider fallback.`,
        });
      }

      if (matchedSubagent.childThreadId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Task ${matchedSubagent.id} runs on a linked environment; cross-environment fallback takeover is not allowed.`,
        });
      }

      if (input.threadId !== undefined && input.threadId !== matchedSubagent.childThreadId) {
        return yield* invalid(
          `taskId ${matchedSubagent.id} does not match child thread ${input.threadId}.`,
        );
      }

      const childThreadId: ThreadId = matchedSubagent.childThreadId;
      const childShell = yield* threads
        .getThreadShell(childThreadId)
        .pipe(Effect.mapError(unavailable));
      if (childShell === null || childShell.deletedAt !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: `Child thread ${childThreadId} was not found.`,
        });
      }
      if (childShell.archivedAt !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Child thread ${childThreadId} is archived and cannot be resumed.`,
        });
      }
      if (
        childShell.lineage.parentThreadId !== parentThreadId ||
        childShell.lineage.relationshipToParent !== "subagent"
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Thread ${childThreadId} is not an owned T3 subagent of this thread.`,
        });
      }

      yield* assertSendableThread(childShell, parentThreadId);
      yield* assertTargetWithinLimits(caller.limits, childShell, caller.scope.client);
      yield* assertSameLink(caller, childShell);

      const childRecords = yield* threads
        .getProjectThreadRecords(
          { projectId: childShell.projectId, threadId: childThreadId },
          ["runs", "turnItems", "runtimeRequests"],
          { turnItemTypes: ["error"] },
        )
        .pipe(Effect.mapError(unavailable));

      const { commandId, messageId } = yield* stableFallbackResumeIds(
        parentScope.requestNamespace,
        matchedSubagent.id,
        input.clientRequestId,
      );

      // Idempotent replay when a prior call with the same clientRequestId already started the run.
      if (input.clientRequestId !== undefined) {
        const replayed = childRecords.runs.find(
          (run) => run.userMessageId === messageId && run.manualContinuationOfRunId !== undefined,
        );
        if (replayed !== undefined) {
          return {
            taskId: matchedSubagent.id,
            childThreadId,
            link: McpInvocationContext.threadLinkFor(
              parentScope,
              childThreadId,
              childRecords.thread.title,
            ),
            continuedRunId: replayed.manualContinuationOfRunId!,
            runId: replayed.id,
            providerInstanceId: replayed.providerInstanceId,
            model: replayed.modelSelection.model,
            status: replayed.status,
            next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
          };
        }
      }

      if (
        childShell.activeRunId !== null ||
        childRecords.runs.some((run) => isActiveRun(run) || run.status === "queued")
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Subagent ${childThreadId} already has an active or queued run.`,
        });
      }

      if (childRecords.runtimeRequests.some((request) => request.status === "pending")) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Subagent ${childThreadId} is waiting on a pending question or approval and cannot be resumed with fallback.`,
        });
      }

      const sourceRun = latestExecutedRun(childRecords.runs);
      if (sourceRun === null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Subagent ${childThreadId} has no executed run to resume.`,
        });
      }
      const rootFailure = latestRootProviderFailure(sourceRun, childRecords.turnItems);
      if (sourceRun.status !== "interrupted" && rootFailure?.class !== "usage_limit") {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: `Subagent ${childThreadId} can only be resumed with fallback when its latest run was interrupted or hit a usage limit (current status: ${sourceRun.status}).`,
        });
      }

      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const dispatched = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: childThreadId,
          messageId,
          text: "",
          attachments: [],
          manualContinuationOfRunId: sourceRun.id,
          useProviderFallback: true,
          dispatchMode: { type: "start_immediately" },
          senderThreadId: parentThreadId,
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail(
                refusal === undefined ? dispatchFailure(error) : escalationDenied(refusal),
              ),
            ),
          ),
        );

      let createdRun = findDispatchedRun(dispatched.storedEvents, messageId);
      if (createdRun === undefined) {
        const refreshed = yield* threads
          .getProjectThreadRecords({ projectId: childShell.projectId, threadId: childThreadId }, [
            "runs",
          ])
          .pipe(Effect.mapError(unavailable));
        createdRun = refreshed.runs.find((run) => run.userMessageId === messageId);
      }
      if (createdRun === undefined) {
        return yield* unavailable();
      }

      return {
        taskId: matchedSubagent.id,
        childThreadId,
        link: McpInvocationContext.threadLinkFor(
          parentScope,
          childThreadId,
          childRecords.thread.title,
        ),
        continuedRunId: sourceRun.id,
        runId: createdRun.id,
        providerInstanceId: createdRun.providerInstanceId,
        model: createdRun.modelSelection.model,
        status: createdRun.status,
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ProviderFallbackToolkit.tools>;

export const layer = McpToolAccess.toLayer(ProviderFallbackToolkit, handlers);
