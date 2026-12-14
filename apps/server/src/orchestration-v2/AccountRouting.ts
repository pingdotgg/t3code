import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER, type ServerProviderFunding } from "@t3tools/contracts/model";
import type {
  AutoRouteExclusion,
  AutoRoutingConstraints,
  ModelSelection,
} from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { isProviderAvailable } from "@t3tools/contracts/provider";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type {
  ProviderCreditGrant,
  ProviderCreditUse,
  ProviderRetryUsageLimitResult,
  ProviderUsageHold,
} from "@t3tools/contracts/providerUsageLimits";
import {
  scheduledWorkflowParticipants,
  type ProviderWorkflowParticipant,
} from "@t3tools/contracts/providerWorkflow";
import type { ScheduledTaskRunUnresolvedFallback } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CodexSettings,
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
  type ServerSettingsError,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  fullReadAt,
  creditsReadAt,
  staleUsageObservations,
} from "@t3tools/provider-core/server/usageLimits";
import { mergedProviderInstanceEnvironmentName } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { usageHistoryForRoutingMs } from "./AutoQuotaHistory.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  acceptedOptionSelections,
  modelPicksEqual,
  pinnedModelSelection,
  resolveSelectableModel,
  withLegacyThinkingLevelOption,
  withModelSelectionOptions,
} from "@t3tools/shared/model";
import {
  canAccountRun,
  isAccountReady,
  orderProviderInstancesForFailover,
  quotaAwareAutoProfiles,
  quotaAwareAutoModelTier,
  quotaAwareAutoTierDistance,
  resolveFallbackProviderDriver,
  resolveQuotaAwareAutoProfiles,
  supportsAccountFailover,
} from "@t3tools/shared/serverSettings";
import {
  AUTH_REFRESH_FAILURE_COOLDOWN_MS,
  codexCreditStanding,
  compareAccountsByHeadroom,
  accountUsageTier,
  compareAccountUsagePriority,
  hasUsableApiCredit,
  isPayPerUseAccount,
  exhaustedUsageWindow,
  hasLiveUsageWindows,
  isCodexCloudAccount,
  isSubscriptionAccount,
  meterReadingShowsRoom,
  accountHeadroomPercent,
  nextWeeklyResetMs,
  planCapacityExpiresBeforeApiCredit,
  softDrainingUsageWindow,
  refusalScopeCoversModel,
  usageHoldMs,
  usageObservationFresh,
  usageWindowLimitEnd,
  usageWindowAppliesToModel,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ApiCreditRecovery from "../provider/ApiCreditRecovery.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PrepaidCreditSpend from "./PrepaidCreditSpend.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export interface AccountRoutingContext {
  readonly settings: Pick<
    ServerSettingsValue,
    | "providerInstanceFailoverOrder"
    | "providerInstances"
    | "projectSettingsOverrides"
    | "failoverLimitedThreads"
    | "fallbackModelSelection"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Accounts with an uncleared usage refusal, including unknown resets. */
  readonly recordedLimits: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ProjectionStore.RecordedUsageLimit>
  >;
  readonly nowMs: number;
  /** Who asks and what is spent, for the prepaid credits the user allowed; absent: none spend. */
  readonly creditAccess?: PrepaidCreditSpend.CreditAccess;
  /** The adapters' verdict for this destination and requested model, evaluated for this search only. */
  readonly workspaceFundingByModel?: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyMap<string, ServerProviderFunding>
  >;
  readonly workspaceFunding?: ReadonlyMap<
    ProviderInstanceId,
    NonNullable<ServerProvider["auth"]["funding"]>
  >;
}

/**
 * The MCP servers each account must sign in to again. An account absent from the map is not known
 * to need any: its servers were not listed, or all of them are signed in.
 */
export type McpSignInsNeeded = ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;

/** Required wherever an account is chosen, so every builder of a routing context decides. */
export interface McpSignIns {
  readonly mcpSignInsNeeded: McpSignInsNeeded;
}

const pendingSignIns = (input: McpSignIns, instanceId: ProviderInstanceId) =>
  input.mcpSignInsNeeded.get(instanceId) ?? [];

const canonicalModel = (provider: ServerProvider, slug: string) =>
  resolveSelectableModel(provider.driver, slug, provider.models) ?? slug;

/**
 * Whether later work, completed or answered, lifts a model-scoped refusal: its model, aliases
 * resolved, is in the scope. A snapshot's `checkedAt` lifts none, since partial updates refresh it
 * without the window they omit; only a meter's own windows read after the refusal do (`refusalHolds`).
 */
export function runLiftsScope(
  providers: ReadonlyArray<ServerProvider>,
): ProjectionStore.UsageScopeMatcher {
  return (instanceId, scope, model) => {
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    return refusalScopeCoversModel(
      provider,
      scope,
      provider === undefined ? model : canonicalModel(provider, model),
    );
  };
}

/**
 * ChatGPT's connected-app cap resets with the week, but the owner or ChatGPT can lift it any time,
 * and nothing says when. The account is held an hour, then its next turn tries it again.
 */
const APP_CAP_RETRY_MS = 60 * 60_000;

const limitEndIso = (end: number) =>
  Number.isFinite(end) ? DateTime.formatIso(DateTime.makeUnsafe(end)) : null;

/** When a limit stops holding, and whether that time is a guess rather than one the provider read. */
interface LimitEnd {
  readonly end: number;
  readonly estimated: boolean;
}

/** When a refusal stops holding: its future reset, else the bounded hold from the refusal. */
export function recordedUsageLimitEnd(
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
): LimitEnd {
  const refusedAt = Date.parse(refusal.refusedAt);
  const parsedReset = refusal.resetAt === null ? NaN : Date.parse(refusal.resetAt);
  const validFutureReset =
    Number.isFinite(parsedReset) && (!Number.isFinite(refusedAt) || parsedReset > refusedAt);
  if (refusal.authRefreshFailure === true) {
    const reset = validFutureReset ? parsedReset : Infinity;
    return {
      end: Math.min(reset, refusedAt + AUTH_REFRESH_FAILURE_COOLDOWN_MS),
      estimated: true,
    };
  }
  if (refusal.appCap === true) {
    const reset = validFutureReset ? parsedReset : Infinity;
    return { end: Math.min(reset, refusedAt + APP_CAP_RETRY_MS), estimated: true };
  }
  return validFutureReset
    ? { end: parsedReset, estimated: false }
    : { end: refusedAt + usageHoldMs(provider.usageLimits), estimated: true };
}

/** Whether a refusal still holds: one scoped to a quota meter ends once a later reading shows room. */
export const refusalHolds = (
  provider: ServerProvider,
  refusal: ProjectionStore.RecordedUsageLimit,
) =>
  refusal.modelScope === undefined ||
  !meterReadingShowsRoom(provider, refusal.modelScope, refusal.refusedAt);

/** Future ends of the refusals that hold `model`; a null model counts only account-wide ones. */
export function refusalEnds(
  provider: ServerProvider,
  refusals: ReadonlyArray<ProjectionStore.RecordedUsageLimit>,
  nowMs: number,
  model: string | null,
): Array<LimitEnd> {
  return refusals.flatMap((refusal) => {
    if (
      !refusalHolds(provider, refusal) ||
      (refusal.modelScope !== undefined &&
        !refusalScopeCoversModel(provider, refusal.modelScope, model))
    )
      return [];
    const end = recordedUsageLimitEnd(provider, refusal);
    return end.end > nowMs ? [end] : [];
  });
}

const CODEX_DRIVER = ProviderDriverKind.make("codex");

/** What a usage limit is judged from: refusals, the provider's readings, and each account's settings. */
type LimitInput = Pick<
  AccountRoutingContext,
  "settings" | "recordedLimits" | "nowMs" | "creditAccess"
>;

const grantState = (provider: ServerProvider, input: LimitInput) =>
  PrepaidCreditSpend.creditGrantState(
    input.settings,
    provider.instanceId,
    input.creditAccess ?? PrepaidCreditSpend.NO_CREDIT_ACCESS,
  );

const canSpendCodexPlanCredits = (provider: ServerProvider) =>
  provider.driver === CODEX_DRIVER && isSubscriptionAccount(provider);

/** How an account's prepaid credits stand for new work; null without credits T3 could spend. */
export function creditUse(provider: ServerProvider, input: LimitInput): ProviderCreditUse | null {
  if (!canSpendCodexPlanCredits(provider)) return null;
  const standing = codexCreditStanding(provider, input.nowMs);
  if (standing === null) return null;
  if (standing === "used_up") return "used_up";
  const grant = grantState(provider, input);
  if (grant !== "granted") return grant;
  return exhaustedUsageWindow(provider, input.nowMs, null) === undefined ? "standby" : "spending";
}

/** Whether new work on this account would spend its prepaid credits rather than its plan. */
function runsOnCredits(provider: ServerProvider, input: LimitInput, model: string | null): boolean {
  return (
    canSpendCodexPlanCredits(provider) &&
    codexCreditStanding(provider, input.nowMs) === "usable" &&
    exhaustedUsageWindow(provider, input.nowMs, model) !== undefined &&
    grantState(provider, input) === "granted"
  );
}

/** When the used-up usage windows stop limiting `model` (null: account-wide), or null if none does. */
function usedUpWindowEnd(provider: ServerProvider, input: LimitInput, model: string | null) {
  const window = exhaustedUsageWindow(provider, input.nowMs, model);
  if (window === undefined || provider.usageLimits === undefined) return null;
  return {
    end: usageWindowLimitEnd(provider.usageLimits, window),
    estimated: window.resetsAt === undefined,
  };
}

/**
 * `usedUpWindowEnd`, or null while the account can run on prepaid credits the user allowed and
 * has left, on included Claude API credits, or on Claude extra usage.
 */
function windowLimitEnd(provider: ServerProvider, input: LimitInput, model: string | null) {
  return runsOnCredits(provider, input, model) ||
    hasUsableApiCredit(provider, input.nowMs) ||
    (provider.driver === "claudeAgent" && accountUsageTier(provider, input.nowMs, model) === 2)
    ? null
    : usedUpWindowEnd(provider, input, model);
}

/**
 * Providers that meter models strictly by quota pools (e.g. Antigravity's Gemini and third-party
 * pools) have no account-wide window. When every advertised model is limited, the account itself
 * has no room until the earliest model's limit ends.
 */
function allPooledModelsLimitedDetail(
  provider: ServerProvider,
  input: LimitInput,
  windowEndFor: typeof windowLimitEnd,
): LimitEnd | null {
  if (provider.models.length === 0) return null;
  const windows = provider.usageLimits?.windows ?? [];
  let hasPoolWindow = false;
  for (const window of windows) {
    const scope = usageWindowScope(provider.driver, window);
    if (scope === "account") return null;
    if (scope !== "model" && scope !== "spending-cap" && scope !== "unknown") {
      hasPoolWindow = true;
    }
  }
  if (!hasPoolWindow) return null;
  let earliest: LimitEnd | null = null;
  for (const entry of provider.models) {
    const modelDetail = usageLimitDetail(provider, input, entry.slug, windowEndFor);
    if (modelDetail === null) return null;
    if (
      earliest === null ||
      modelDetail.end < earliest.end ||
      (modelDetail.end === earliest.end && !modelDetail.estimated && earliest.estimated)
    ) {
      earliest = modelDetail;
    }
  }
  return earliest;
}

/** Active transient OAuth refresh cooldown end for this account, or null when none holds. */
function authRefreshCooldownDetail(
  provider: ServerProvider,
  input: Pick<AccountRoutingContext, "recordedLimits" | "nowMs">,
): LimitEnd | null {
  const ends = refusalEnds(
    provider,
    (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) => refusal.authRefreshFailure === true,
    ),
    input.nowMs,
    null,
  );
  return ends.length === 0 ? null : ends.reduce((last, end) => (end.end > last.end ? end : last));
}

/** Whether a recent transient OAuth refresh failure is currently cooling this account down. */
export function hasActiveAuthRefreshCooldown(
  provider: ServerProvider,
  recordedLimits: AccountRoutingContext["recordedLimits"],
  nowMs: number,
): boolean {
  return authRefreshCooldownDetail(provider, { recordedLimits, nowMs }) !== null;
}

/** The last refusal or used-up window holding `model` (omitted: account-wide), or null if none does. */
function accountLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  const refreshCooldown = authRefreshCooldownDetail(provider, input);
  if (isPayPerUseAccount(provider)) {
    if (accountUsageTier(provider, input.nowMs, model) !== null) return refreshCooldown;
    const cycleEnd = Date.parse(provider.payPerUse?.cycleEnd ?? "");
    const payEnd: LimitEnd = {
      end: cycleEnd > input.nowMs ? cycleEnd : Infinity,
      estimated: false,
    };
    return refreshCooldown !== null && refreshCooldown.end > payEnd.end ? refreshCooldown : payEnd;
  }
  if (!isSubscriptionAccount(provider)) return refreshCooldown;
  const direct = usageLimitDetail(provider, input, model, windowEndFor);
  const usageDetail =
    direct !== null || model !== undefined
      ? direct
      : allPooledModelsLimitedDetail(provider, input, windowEndFor);
  if (usageDetail === null) return refreshCooldown;
  return refreshCooldown !== null && refreshCooldown.end > usageDetail.end
    ? refreshCooldown
    : usageDetail;
}

function usageLimitDetail(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
  windowEndFor = windowLimitEnd,
): LimitEnd | null {
  const canonical = model === undefined ? null : canonicalModel(provider, model);
  const allRefusals = input.recordedLimits.get(provider.instanceId) ?? [];
  const apiCreditAvailable = hasUsableApiCredit(provider, input.nowMs);
  const planEnds = refusalEnds(
    provider,
    allRefusals.filter((refusal) => refusal.apiCredit !== true),
    input.nowMs,
    canonical,
  );
  const windowEnd = windowEndFor(provider, input, canonical);
  if (windowEnd !== null) planEnds.push(windowEnd);
  if (apiCreditAvailable) {
    const apiEnds = refusalEnds(
      provider,
      allRefusals.filter(
        (refusal) => refusal.apiCredit === true || refusal.authRefreshFailure === true,
      ),
      input.nowMs,
      canonical,
    );
    return apiEnds.length === 0
      ? null
      : apiEnds.reduce((last, end) => (end.end > last.end ? end : last));
  }
  if (planEnds.length === 0) {
    if (provider.driver === "claudeAgent") {
      if (accountUsageTier(provider, input.nowMs, canonical) === null)
        return { end: Infinity, estimated: false };
    } else if (
      provider.usageLimits?.usageAllowed === false &&
      !runsOnCredits(provider, input, canonical) &&
      !provider.usageLimits.windows.some((window) => {
        const scope = usageWindowScope(provider.driver, window);
        return (
          scope !== "spending-cap" &&
          scope !== "unknown" &&
          usageWindowAppliesToModel(provider, window, canonical)
        );
      })
    ) {
      return { end: Infinity, estimated: false };
    }
  }
  return planEnds.length === 0
    ? null
    : planEnds.reduce((last, end) => (end.end > last.end ? end : last));
}

/** When the last refusal or used-up window holding `model` (omitted: account-wide) ends, or null if none does. */
function accountLimitEnd(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
): number | null {
  return accountLimitDetail(provider, input, model)?.end ?? null;
}

function accountLimit(
  provider: ServerProvider,
  input: LimitInput,
  model?: string,
): LaunchLimit | null {
  const end = accountLimitEnd(provider, input, model);
  if (end === null) return null;
  const credits = creditUse(provider, input);
  return {
    instanceId: provider.instanceId,
    limitedUntil: limitEndIso(end),
    ...(credits === null ? {} : { credits }),
  };
}

/** Whether new work can start on an account now, judged as every launch and delegation judges it. */
function accountAdmission(
  provider: ServerProvider,
  input: LimitInput,
): ProviderRetryUsageLimitResult {
  const limit = accountLimitDetail(provider, input);
  const credits = creditUse(provider, input);
  return {
    ...(limit === null
      ? {}
      : {
          limitedUntil: limitEndIso(limit.end),
          ...(limit.estimated ? { estimated: true as const } : {}),
        }),
    ...(credits === null ? {} : { credits }),
  };
}

function apiCreditCheckableHold(
  providers: ReadonlyArray<ServerProvider>,
  provider: ServerProvider,
  nowMs: number,
): boolean {
  const credit = provider.payPerUse;
  if (
    !provider.installed ||
    provider.auth.status !== "authenticated" ||
    credit === undefined ||
    credit.enabled === false ||
    credit.configurationError !== undefined ||
    credit.balanceState !== "exhausted" ||
    credit.grantStopped === true ||
    !(credit.grantUsd > 0)
  )
    return false;
  const linkedPlan = providers.find((entry) => entry.instanceId === credit.linkedPlanInstanceId);
  if (
    linkedPlan?.driver !== provider.driver ||
    !linkedPlan.enabled ||
    isPayPerUseAccount(linkedPlan) ||
    (isPayPerUseAccount(provider) && linkedPlan.instanceId === provider.instanceId)
  )
    return false;
  const cycleEndMs = Date.parse(credit.cycleEnd);
  return (
    cycleEndMs > nowMs &&
    !planCapacityExpiresBeforeApiCredit(providers, provider.driver, cycleEndMs, nowMs)
  );
}

function accountUsageHold(
  provider: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  input: LimitInput,
): ProviderUsageHold | null {
  if (
    !provider.enabled ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated"
  )
    return null;
  if (isPayPerUseAccount(provider)) {
    return apiCreditCheckableHold(providers, provider, input.nowMs)
      ? { instanceId: provider.instanceId, apiCredit: true }
      : null;
  }
  if (!isSubscriptionAccount(provider)) return null;
  if (hasUsableApiCredit(provider, input.nowMs)) {
    // Mirrors usageLimitDetail: while API credits are usable, only account-wide API-credit
    // refusals hold the account and plan refusals do not block routing.
    const apiRefusals = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) => refusal.modelScope === undefined && refusal.apiCredit === true,
    );
    const last = refusalEnds(provider, apiRefusals, input.nowMs, null).reduce<LimitEnd | null>(
      (latest, end) => (latest === null || end.end > latest.end ? end : latest),
      null,
    );
    return last === null
      ? null
      : {
          instanceId: provider.instanceId,
          heldUntil: DateTime.formatIso(DateTime.makeUnsafe(last.end)),
          ...(last.estimated ? { estimated: true as const } : {}),
        };
  }
  const windowBlocked = windowLimitEnd(provider, input, null) !== null;
  if (!windowBlocked) {
    const refusals = (input.recordedLimits.get(provider.instanceId) ?? []).filter(
      (refusal) =>
        refusal.modelScope === undefined &&
        refusal.apiCredit !== true &&
        refusal.authRefreshFailure !== true,
    );
    const appCap = refusals.some((refusal) => refusal.appCap === true);
    const last = refusalEnds(provider, refusals, input.nowMs, null).reduce<LimitEnd | null>(
      (latest, end) => (latest === null || end.end > latest.end ? end : latest),
      null,
    );
    if (last !== null || appCap) {
      return {
        instanceId: provider.instanceId,
        ...(last === null
          ? {}
          : {
              heldUntil: DateTime.formatIso(DateTime.makeUnsafe(last.end)),
              ...(last.estimated ? { estimated: true as const } : {}),
            }),
        ...(appCap ? { appCap: true as const } : {}),
      };
    }
    if (accountUsageTier(provider, input.nowMs, null) !== null) return null;
  }
  return apiCreditCheckableHold(providers, provider, input.nowMs)
    ? { instanceId: provider.instanceId, apiCredit: true }
    : null;
}

/**
 * Accounts that `retryAccount` can actually act on, or that ChatGPT's app cap stopped with no
 * turn run since. Disabled/unavailable/signed-out accounts and used-up plan windows with no
 * checkable API-credit hold are omitted.
 */
function usageHolds(
  providers: ReadonlyArray<ServerProvider>,
  input: LimitInput,
): Array<ProviderUsageHold> {
  return providers.flatMap<ProviderUsageHold>((provider) => {
    const hold = accountUsageHold(provider, providers, input);
    return hold === null ? [] : [hold];
  });
}

/** Whether a recorded usage refusal still holds `model` on this account. */
export function recordedLimitHolds(
  provider: ServerProvider,
  recordedLimits: AccountRoutingContext["recordedLimits"],
  nowMs: number,
  model: string,
): boolean {
  return (
    refusalEnds(
      provider,
      recordedLimits.get(provider.instanceId) ?? [],
      nowMs,
      canonicalModel(provider, model),
    ).length > 0
  );
}
const isBackgroundContext = (input: {
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
}): boolean => input.background === true || input.scheduled === true;

/** The model this account would run for `model`, usage limits aside, or null when it cannot. */
type ModelAdmissionInput = Pick<AccountRoutingContext, "settings"> & {
  readonly projectId: ProjectId;
  readonly model: string;
  readonly background?: boolean | undefined;
  readonly scheduled?: boolean | undefined;
};

function runnableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  return canAccountRun(provider, input.settings, input.projectId, {
    background: isBackgroundContext(input),
  })
    ? resolveSelectableModel(provider.driver, input.model, provider.models)
    : null;
}

/** The model this subscription account would run for `model`, usage limits aside, or null when it cannot. */
function usableModel(provider: ServerProvider, input: ModelAdmissionInput): string | null {
  return isSubscriptionAccount(provider) ? runnableModel(provider, input) : null;
}

/** A limit whose end is known; Infinity marks a refusal or lapsed grant with no reset. */
const knownLimitEnd = (limit: LimitEnd | null) =>
  limit !== null && Number.isFinite(limit.end) ? limit : null;

export function autoFundingEvidence(
  provider: ServerProvider,
  model: string | null,
  context: Pick<AccountRoutingContext, "workspaceFunding" | "workspaceFundingByModel">,
): { funding: ServerProviderFunding | undefined; source: AutoRouteExclusion["fundingSource"] } {
  const modelFunding = provider.models.find((entry) => entry.slug === model)?.funding;
  if (provider.auth.fundingScope === "workspace") {
    if (modelFunding === "metered" || modelFunding === "unknown")
      return { funding: modelFunding, source: "model" };
    const funding = context.workspaceFundingByModel
      ? model === null
        ? undefined
        : context.workspaceFundingByModel.get(provider.instanceId)?.get(model)
      : context.workspaceFunding?.get(provider.instanceId);
    return { funding, source: "workspace" };
  }
  if (modelFunding !== undefined) return { funding: modelFunding, source: "model" };
  const funding = provider.auth.funding;
  return { funding, source: funding === undefined ? "none" : "snapshot" };
}

export function autoDiagnosticModel(provider: ServerProvider, model: string | null): string | null {
  return model !== null &&
    /^[a-z0-9][a-z0-9_.:/-]{0,95}$/i.test(model) &&
    provider.models.some((entry) => entry.slug === model && !entry.isCustom)
    ? model
    : null;
}

/** Checks a proposed automatic pick before ranking it or waiting for its usage to reset. */
export function automaticAccountEligibility(
  provider: ServerProvider,
  input: LimitInput &
    ModelAdmissionInput &
    Pick<AccountRoutingContext, "workspaceFunding" | "workspaceFundingByModel">,
) {
  const model = runnableModel(provider, input);
  if (
    model === null ||
    (provider.auth.loginExpiresAt && Date.parse(provider.auth.loginExpiresAt) <= input.nowMs)
  )
    return { kind: "account_unavailable" } as const;
  if (isCodexCloudAccount(provider)) return { kind: "metered" } as const;
  const { funding } = autoFundingEvidence(provider, model, input);
  if (isPayPerUseAccount(provider)) return { kind: "metered" } as const;
  if (funding !== "included")
    return { kind: funding === "metered" ? "metered" : "funding_unverified" } as const;
  const limit = usageLimitDetail(provider, input, model);
  const onCredits = runsOnCredits(provider, input, model);
  const usageAllowed =
    onCredits ||
    hasUsableApiCredit(provider, input.nowMs) ||
    provider.usageLimits?.usageAllowed !== false;
  // A scoped reset cannot lift a separate account refusal whose end is unknown.
  const recovery =
    usageAllowed || knownLimitEnd(usageLimitDetail(provider, input)) !== null
      ? knownLimitEnd(limit)
      : null;
  return {
    kind: limit === null && usageAllowed ? "eligible" : "usage_limited",
    model,
    onCredits,
    limitedUntilMs: recovery?.end ?? null,
    ...(recovery?.estimated ? { limitedUntilEstimated: true as const } : {}),
  } as const;
}

/** The model this subscription account would run for `model` now, or null when it cannot take the turn. */
export function modelWithRoom(
  provider: ServerProvider,
  input: AccountRoutingContext & { readonly projectId: ProjectId; readonly model: string },
): string | null {
  const model = usableModel(provider, input);
  return model === null || accountLimitEnd(provider, input, model) !== null ? null : model;
}

/**
 * When a stopped run's next turn on `selection` can start: now if that account has room for it,
 * else when the last limit holding it ends. Where the run stopped, Infinity while any refusal
 * recorded there holds it, whatever its end: only a lift shows room there, since resuming when a
 * guessed end passes would refuse again every hour. Null when that account cannot run it.
 */
export function recoveryRoomAt(
  input: AccountRoutingContext & {
    readonly selection: ModelSelection;
    readonly projectId: ProjectId;
    readonly stopped: { readonly instanceId: ProviderInstanceId; readonly model: string };
  },
): number | null {
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === input.selection.instanceId,
  );
  if (provider === undefined) return null;
  const model = usableModel(provider, { ...input, model: input.selection.model });
  if (model === null) return null;
  if (
    provider.instanceId === input.stopped.instanceId &&
    model === canonicalModel(provider, input.stopped.model) &&
    (input.recordedLimits.get(provider.instanceId) ?? []).some(
      (refusal) =>
        refusal.authRefreshFailure !== true &&
        (!hasUsableApiCredit(provider, input.nowMs) || refusal.apiCredit === true) &&
        refusalHolds(provider, refusal) &&
        (refusal.modelScope === undefined ||
          refusalScopeCoversModel(provider, refusal.modelScope, model)),
    )
  )
    return Infinity;
  return accountLimitEnd(provider, input, model) ?? input.nowMs;
}

interface AccountSearch extends AccountRoutingContext {
  readonly driver: ProviderDriverKind;
  readonly projectId: ProjectId;
  readonly model: string;
  /** Order each health tier by soonest weekly reset on `model` first, then headroom and saved order. */
  readonly preferEarliestReset?: boolean;
  /** Automatic picks require a payer declaration. Explicit account routing retains its policy. */
  readonly funding?: "verified";
  readonly background?: boolean | undefined;
}

export interface AutoQuotaCandidateRequest {
  readonly projectId: ProjectId;
  readonly requesterThreadId?: ThreadId;
  readonly cwd: string | null;
  readonly registered: ReadonlySet<ProviderInstanceId>;
  readonly acceptsAccount?: (provider: ServerProvider) => boolean;
  readonly requiredOptions?: ModelSelection["options"];
  readonly acceptsSelection?: (provider: ServerProvider, selection: ModelSelection) => boolean;
  readonly includeTierAlternatives?: boolean;
  readonly seats: readonly ProviderWorkflowParticipant[];
  /** A pending first prompt re-probes its own destination while using cached observations for peers. */
  readonly refreshWorkspaceInstanceId?: ProviderInstanceId;
  /** An excluded fallback cannot cover a stale negative snapshot on another provider. */
  readonly refreshUnavailable?: boolean;
  readonly retrying?: boolean;
  readonly cachedOnly?: boolean;
  readonly background?: boolean;
}

export interface AutoQuotaCandidateContext extends AccountRoutingContext {
  readonly catalogEvidence?: "known" | "unknown";
  readonly dropped?: readonly AutoRouteExclusion[];
  readonly settings: AccountRoutingContext["settings"] &
    Pick<ServerSettingsValue, "delegatedTaskModelSelections">;
  readonly projectId: ProjectId;
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly executableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly mcpSignInsNeeded: McpSignInsNeeded;
}

export type ObserveAccount = (id: ProviderInstanceId, reason: AccountEligibility) => void;

export type AccountEligibility =
  | "eligible"
  | "driver_pinned"
  | "unsupported_driver"
  | "account_unavailable"
  | "metered"
  | "funding_unverified"
  | "usage_limited";

/**
 * Accounts of `driver` that can run `model` now: plan usage before prepaid credits, signed-in MCP
 * before pending sign-in, then healthy with live usage, unread, and soft-draining. Within each
 * tier: headroom (or earliest weekly reset with `preferEarliestReset`), weekly reset, saved order.
 */
/**
 * Whether T3 can tell an account's room for `model`: either the driver reports usage resets and
 * rejected logins directly, or this account already carries live usage windows or active usage
 * refusals covering `model` (AB#7597).
 */
function providerKnowsModelRoom(
  provider: ServerProvider,
  input: Pick<AccountRoutingContext, "nowMs"> & {
    readonly recordedLimits?: AccountRoutingContext["recordedLimits"];
  },
  model: string | null = null,
): boolean {
  if (supportsAccountFailover(provider.driver)) return true;
  const canonical = model === null ? null : canonicalModel(provider, model);
  const windows = provider.usageLimits?.windows ?? [];
  if (
    windows.some(
      (window) =>
        window.resetsAt !== undefined &&
        Date.parse(window.resetsAt) > input.nowMs &&
        (canonical === null || usageWindowAppliesToModel(provider, window, canonical)),
    )
  ) {
    return true;
  }
  const refusals = input.recordedLimits?.get(provider.instanceId) ?? [];
  return refusals.some((refusal) => {
    if (
      canonical !== null &&
      refusal.modelScope !== undefined &&
      !refusalScopeCoversModel(provider, refusal.modelScope, canonical)
    ) {
      return false;
    }
    return recordedUsageLimitEnd(provider, refusal).end > input.nowMs;
  });
}

function driverKnowsModelRoom(
  input: Pick<AccountRoutingContext, "providers" | "nowMs"> & {
    readonly recordedLimits?: AccountRoutingContext["recordedLimits"];
  },
  driver: ProviderDriverKind,
  model: string | null = null,
): boolean {
  return (
    supportsAccountFailover(driver) ||
    input.providers.some(
      (provider) => provider.driver === driver && providerKnowsModelRoom(provider, input, model),
    )
  );
}

/** An API account that cannot take the work must not change how the others are chosen. */
const hasRunnableApiAccount = (
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  work: Omit<ModelAdmissionInput, "model"> & { readonly nowMs: number },
) =>
  providers.some(
    (provider) =>
      provider.driver === driver &&
      (isPayPerUseAccount(provider) || hasUsableApiCredit(provider, work.nowMs)) &&
      canAccountRun(provider, work.settings, work.projectId, {
        background: isBackgroundContext(work),
      }),
  );

/** Weekly resets nearer than this count as this far, so an account about to reset does not run away with the score. */
const SCHEDULED_MIN_RESET_HOURS = 6;
/** An account that reports no weekly reset is scored as if it were a week away. */
const SCHEDULED_UNKNOWN_RESET_HOURS = 168;

/** Allowance left per hour until it is lost: spends the plan that would otherwise expire unused. */
function scheduledAccountScore(provider: ServerProvider, nowMs: number, model: string): number {
  const reset = nextWeeklyResetMs(provider, nowMs, model);
  const hours = reset === null ? SCHEDULED_UNKNOWN_RESET_HOURS : (reset - nowMs) / 3_600_000;
  return (
    accountHeadroomPercent(provider, nowMs, model) / Math.max(hours, SCHEDULED_MIN_RESET_HOURS)
  );
}
export function accountsWithRoom(
  input: AccountSearch & McpSignIns,
  observe?: ObserveAccount,
): ReadonlyArray<{
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** New work on it spends the prepaid credits the user allowed, not plan usage. */
  readonly onCredits: boolean;
}> {
  if (input.funding !== "verified" && !driverKnowsModelRoom(input, input.driver, input.model)) {
    if (observe)
      for (const provider of input.providers) observe(provider.instanceId, "unsupported_driver");
    return [];
  }
  const eligible = input.providers.flatMap((provider) => {
    const admission = accountSearchEligibility(provider, input);
    observe?.(provider.instanceId, admission.kind);
    if (admission.kind !== "eligible") return [];
    const softDraining =
      softDrainingUsageWindow(provider, input.nowMs, admission.model) !== undefined;
    return [
      {
        provider,
        instanceId: provider.instanceId,
        model: admission.model,
        onCredits: admission.onCredits,
        healthTier: softDraining
          ? 2
          : hasLiveUsageWindows(provider, input.nowMs, admission.model)
            ? 0
            : 1,
        score: input.preferEarliestReset
          ? scheduledAccountScore(provider, input.nowMs, admission.model)
          : 0,
      },
    ];
  });
  const billingPriority = hasRunnableApiAccount(input.providers, input.driver, input);
  const needsSignIn = (account: { readonly instanceId: ProviderInstanceId }) =>
    pendingSignIns(input, account.instanceId).length > 0;
  return orderProviderInstancesForFailover(input.settings.providerInstanceFailoverOrder, eligible)
    .toSorted((a, b) => {
      if (a.onCredits !== b.onCredits) return Number(a.onCredits) - Number(b.onCredits);
      // Expiring plan windows and API grants are spent before capacity that keeps.
      const billing = billingPriority
        ? compareAccountUsagePriority(a.provider, b.provider, input.nowMs, a.model)
        : 0;
      if (billing !== 0) return billing;
      if (needsSignIn(a) !== needsSignIn(b)) return Number(needsSignIn(a)) - Number(needsSignIn(b));
      // Keep known-healthy > unread > soft-draining ahead of preferEarliestReset so scheduled runs avoid soft-draining accounts.
      if (a.healthTier !== b.healthTier) return a.healthTier - b.healthTier;
      if (input.preferEarliestReset && a.score !== b.score) return b.score - a.score;
      return compareAccountsByHeadroom(a, b, input.nowMs);
    })
    .map(({ instanceId, model, onCredits }) => ({ instanceId, model, onCredits }));
}

function accountSearchEligibility(provider: ServerProvider, input: AccountSearch) {
  if (provider.driver !== input.driver) return { kind: "driver_pinned" } as const;
  if (input.funding === "verified") return automaticAccountEligibility(provider, input);
  if (!providerKnowsModelRoom(provider, input, input.model))
    return { kind: "unsupported_driver" } as const;
  const model = usableModel(provider, input);
  if (model === null) return { kind: "account_unavailable" } as const;
  const limitedUntilMs = accountLimitEnd(provider, input, model);
  return {
    kind: limitedUntilMs === null ? "eligible" : "usage_limited",
    model,
    onCredits: runsOnCredits(provider, input, model),
    limitedUntilMs,
  } as const;
}

/** Accounts of `driver` that could run `model` but for usage, each with when its limits on it end. */
function accountsByLimitEnd(input: AccountSearch) {
  if (input.funding !== "verified" && !driverKnowsModelRoom(input, input.driver, input.model)) {
    return [];
  }
  return input.providers.flatMap((provider) => {
    const admission = accountSearchEligibility(provider, input);
    return admission.kind === "eligible" ||
      (admission.kind === "usage_limited" && admission.limitedUntilMs !== null)
      ? [{ instanceId: provider.instanceId, model: admission.model, end: admission.limitedUntilMs }]
      : [];
  });
}

/** When a waiting thread can switch accounts of its provider. */
export function nextAccountRoomAt(
  input: AccountSearch & { readonly exceptInstanceId: ProviderInstanceId },
): number | null {
  const ends = accountsByLimitEnd(input).flatMap(({ instanceId, end }) =>
    instanceId === input.exceptInstanceId || end === null ? [] : [end],
  );
  return ends.length === 0 ? null : Math.min(...ends);
}

/**
 * The models a cross-provider failover tries on `driver`: its built-in Auto profiles ranked across
 * its accounts in the saved order, else the provider's default model. A task that asked for a tier
 * or a floor also tries the catalog's other models, nearest tier first and none below the floor.
 */
function driverFailoverModels(
  settings: AccountRoutingContext["settings"],
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  constraints: AutoRoutingConstraints | undefined,
): ReadonlyArray<Pick<ModelSelection, "model" | "options"> & { readonly tierDistance: number }> {
  const tiered = constraints?.capabilityTier !== undefined || constraints?.minTier !== undefined;
  const profileLists = orderProviderInstancesForFailover(
    settings.providerInstanceFailoverOrder,
    providers.filter((provider) => provider.driver === driver),
  ).map((account) => ({
    account,
    profiles: tiered
      ? resolveQuotaAwareAutoProfiles(account, () => true, [], true).map((choice) => () => choice)
      : quotaAwareAutoProfiles(account),
  }));
  const maxRank = Math.max(0, ...profileLists.map(({ profiles }) => profiles.length));
  const candidates: Array<ReturnType<typeof driverFailoverModels>[number]> = [];
  const seen = new Set<string>();
  for (let rank = 0; rank < maxRank; rank += 1) {
    for (const { account, profiles } of profileLists) {
      const choice = profiles[rank]?.() ?? null;
      if (choice === null || seen.has(choice.model)) continue;
      seen.add(choice.model);
      const model = account.models.find((entry) => entry.slug === choice.model);
      const tierDistance = quotaAwareAutoTierDistance(model ?? { slug: choice.model }, constraints);
      if (tierDistance === null) continue;
      candidates.push({
        model: choice.model,
        ...(choice.options?.length ? { options: choice.options } : {}),
        tierDistance,
      });
    }
  }
  if (candidates.length > 0) return candidates.sort((a, b) => a.tierDistance - b.tierDistance);
  const fallback = DEFAULT_MODEL_BY_PROVIDER[driver];
  if (fallback === undefined) return [];
  const tierDistance = quotaAwareAutoTierDistance({ slug: fallback }, constraints);
  return tierDistance === null ? [] : [{ model: fallback, tierDistance }];
}

export interface AccountRouteInput extends AccountRoutingContext, McpSignIns {
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  /** The account the thread already runs on; null for a thread with no run yet. */
  readonly currentInstanceId: ProviderInstanceId | null;
  /** The current account produced thinking in the thread's history, which no other may replay. */
  readonly currentHoldsThinking?: boolean | undefined;
  /** A scheduled task's run, which spends the room that would be lost first. */
  readonly scheduled?: boolean | undefined;
  /** A background/automated/delegated run, which must never consume interactive-only accounts. */
  readonly background?: boolean | undefined;
  readonly observe?: ObserveAccount;
}

/**
 * Where a selection that names a pay-per-use account runs: a thread keeps an account with room
 * unless a better-billed one ranks above it, or while it has plan room and holds its thinking; else
 * the top one with room. A named plan account is the caller's choice and stays. With none, it keeps
 * a plan account that can still run, else the one whose limit ends first. Auto selections resolve through `AutoQuotaRouting` instead.
 */
export function routeAccount(input: AccountRouteInput): ModelSelection {
  const selection = input.selection;
  if (selection.quotaAwareAuto === true) return selection;
  const named = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (named === undefined || !isPayPerUseAccount(named)) return selection;
  const driver = named.driver;
  const background = isBackgroundContext(input);
  const current = input.providers.find(
    (provider) =>
      provider.instanceId === input.currentInstanceId &&
      provider.driver === driver &&
      (!background || isProviderInstanceBackgroundAllowed(input.settings, provider.instanceId)),
  );
  const search = {
    ...input,
    background,
    driver,
    model: selection.model,
    preferEarliestReset: input.scheduled === true,
  };
  const backgroundSearch = { ...search, background: true };
  const withRoom =
    input.observe && input.settings.failoverLimitedThreads
      ? accountsWithRoom(backgroundSearch, input.observe)
      : accountsWithRoom(backgroundSearch);
  const pickWithRoom = () => {
    if (current !== undefined && !isPayPerUseAccount(current)) {
      const model = modelWithRoom(current, search);
      if (model !== null) {
        const keep = { instanceId: current.instanceId, model };
        // Moving a thread with saved thinking starts it fresh, so plan room outweighs rank.
        const pinned =
          input.currentHoldsThinking === true &&
          accountUsageTier(current, input.nowMs, model) === 0;
        if (pinned) return keep;
        // Plan usage comes first, then no sign-in, so the top one is the move or there is none.
        const top = withRoom[0];
        if (top === undefined || top.instanceId === current.instanceId) return keep;
        const better = input.providers.find((provider) => provider.instanceId === top.instanceId);
        if (better && compareAccountUsagePriority(better, current, input.nowMs, model) < 0) {
          return top;
        }
        const onCredits = runsOnCredits(current, input, canonicalModel(current, model));
        if (onCredits && !top.onCredits) return top;
        const signedIn = pendingSignIns(input, current.instanceId).length === 0;
        return !signedIn &&
          pendingSignIns(input, top.instanceId).length === 0 &&
          (onCredits || !top.onCredits)
          ? top
          : keep;
      }
    }
    const top = withRoom[0];
    if (top === undefined) return undefined;
    const namedModel = runnableModel(named, search);
    if (namedModel !== null && accountLimitEnd(named, input, namedModel) === null) {
      const topProvider = input.providers.find(
        (provider) => provider.instanceId === top.instanceId,
      );
      if (
        topProvider &&
        compareAccountUsagePriority(topProvider, named, input.nowMs, namedModel) > 0
      ) {
        return { instanceId: named.instanceId, model: namedModel };
      }
    }
    return top;
  };
  const pickTarget = () => {
    const picked = pickWithRoom();
    if (picked !== undefined) return picked;
    // No plan account has room. A thread keeps a plan account that can still run, else stays on
    // the pay-per-use account the caller explicitly named.
    const keep = current !== undefined && !isPayPerUseAccount(current) ? current : undefined;
    const kept = keep === undefined ? null : runnableModel(keep, search);
    if (keep !== undefined && kept !== null) return { instanceId: keep.instanceId, model: kept };
    return undefined;
  };
  const target = pickTarget();
  if (
    target === undefined ||
    (target.instanceId === selection.instanceId && target.model === selection.model)
  ) {
    return selection;
  }
  const routed = { ...selection, instanceId: target.instanceId, model: target.model };
  return modelPicksEqual(routed, selection) ? selection : routed;
}

/** Why a launch started on another account than the one it named. */
export type LaunchFailover =
  | { readonly reason: "usageLimit"; readonly crossProviderFrom?: ProviderInstanceId }
  | { readonly reason: "signedOut" }
  | { readonly reason: "mcpSignIn"; readonly mcpServers: ReadonlyArray<string> };

interface LaunchInput {
  /** Recheck a queued selection only for exhaustion, preserving its other launch choices. */
  readonly queue?: {
    readonly threadLimited: boolean;
    readonly runtimeMode: RuntimeMode;
    readonly sameDriverOnly: boolean;
    readonly auto: boolean;
    readonly runId: RunId;
  };
  readonly selection: ModelSelection;
  readonly projectId: ProjectId;
  /** What the task asked Auto for; a move to another model keeps it. */
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
  readonly scheduled?: boolean | undefined;
  readonly background?: boolean | undefined;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
}

export interface LaunchRoute {
  /** A known limit with no eligible destination must leave the message in the queue. */
  readonly queueBlocked?: true;
  readonly selection: ModelSelection;
  /** Null when the launch stays on the account it named. */
  readonly failover: LaunchFailover | null;
}

/**
 * Routes a named launch within its provider, or to the saved sign-out fallback.
 */
function routeNamedLaunch(input: AccountRoutingContext & McpSignIns & LaunchInput): LaunchRoute {
  const stay: LaunchRoute = { selection: input.selection, failover: null };
  if (input.selection.quotaAwareAuto === true) return stay;
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (current === undefined) return stay;
  const disallowedForBackground =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, current.instanceId);
  if (!disallowedForBackground) {
    const selection = routeAccount({ ...input, currentInstanceId: input.selection.instanceId });
    if (selection !== input.selection) {
      return { selection, failover: null };
    }
  }
  if (!input.settings.failoverLimitedThreads && !disallowedForBackground) {
    return stay;
  }
  const signedOut = current.enabled && current.auth.status === "unauthenticated";
  const limited = accountLimitEnd(current, input, input.selection.model) !== null;
  const onCredits =
    !limited && runsOnCredits(current, input, canonicalModel(current, input.selection.model));
  const mcpServers = pendingSignIns(input, current.instanceId);
  if (!disallowedForBackground && !signedOut && !limited && !onCredits && mcpServers.length === 0)
    return stay;
  const others = accountsWithRoom({
    ...input,
    background: true,
    driver: current.driver,
    model: input.selection.model,
    preferEarliestReset: input.scheduled === true,
  }).filter((account) => account.instanceId !== current.instanceId);
  const onPlan = (account: (typeof others)[number]) => !account.onCredits;
  const signedIn = (account: (typeof others)[number]) =>
    pendingSignIns(input, account.instanceId).length === 0;
  const target =
    disallowedForBackground || signedOut || limited
      ? others[0]
      : onCredits
        ? (others.find(onPlan) ?? (mcpServers.length > 0 ? others.find(signedIn) : undefined))
        : others.find((account) => signedIn(account) && onPlan(account));
  if (target !== undefined) {
    return {
      selection: { ...input.selection, instanceId: target.instanceId, model: target.model },
      failover: signedOut
        ? { reason: "signedOut" }
        : disallowedForBackground || limited || (onCredits && onPlan(target))
          ? { reason: "usageLimit" }
          : { reason: "mcpSignIn", mcpServers },
    };
  }
  const fallback =
    signedOut || disallowedForBackground
      ? fallbackLaunch({ ...input, background: true }, current)
      : null;
  return fallback === null
    ? stay
    : { selection: fallback, failover: { reason: signedOut ? "signedOut" : "usageLimit" } };
}

function alternateLaunches(
  input: AccountRoutingContext & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly allowWhenFailoverOff?: boolean },
) {
  if (!input.settings.failoverLimitedThreads && options?.allowWhenFailoverOff !== true) return [];
  return crossProviderSearches(input, primaryDriver, { background: true });
}

/**
 * Saved fallbacks that cannot resolve to any eligible subscription account on this machine,
 * with why each was dropped. Evaluated regardless of current usage limits so broken fallbacks
 * surface on runs before every other provider runs out of usage.
 */
export function unresolvedFallbackSelections(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
    readonly background?: boolean | undefined;
    readonly scheduled?: boolean | undefined;
  },
): ReadonlyArray<ScheduledTaskRunUnresolvedFallback> {
  const fallbacks = input.fallbackModelSelections;
  if (!fallbacks?.length) return [];
  const background = isBackgroundContext(input);
  const unresolved: Array<ScheduledTaskRunUnresolvedFallback> = [];
  const seen = new Set<string>();
  const push = (entry: ScheduledTaskRunUnresolvedFallback) => {
    const key = `${entry.instanceId}\0${entry.model}\0${entry.reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    unresolved.push(entry);
  };
  for (const selection of fallbacks) {
    const driver = resolveFallbackProviderDriver({
      instanceId: selection.instanceId,
      providers: input.providers,
      providerInstances: input.settings.providerInstances,
    });
    if (driver === undefined) {
      push({
        instanceId: selection.instanceId,
        model: selection.model,
        reason: "account_not_found",
      });
      continue;
    }
    const driverProviders = input.providers.filter((provider) => provider.driver === driver);
    if (driverProviders.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "account_not_found",
      });
      continue;
    }
    const eligibleOfDriver = driverProviders.filter(
      (provider) =>
        isSubscriptionAccount(provider) &&
        canAccountRun(provider, input.settings, input.projectId, { background }),
    );
    if (eligibleOfDriver.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "no_eligible_account",
      });
      continue;
    }
    const observable = eligibleOfDriver.filter((provider) =>
      providerKnowsModelRoom(provider, input, selection.model),
    );
    if (!driverKnowsModelRoom(input, driver, selection.model) || observable.length === 0) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "unsupported_driver",
      });
      continue;
    }
    const supportsModel = observable.some(
      (provider) =>
        resolveSelectableModel(provider.driver, selection.model, provider.models) !== null,
    );
    if (!supportsModel) {
      push({
        instanceId: selection.instanceId,
        driver,
        model: selection.model,
        reason: "model_unavailable",
      });
    }
  }
  return unresolved;
}

/** The other providers a launch could run on, each with the model it would search for. */
function crossProviderSearches(
  input: AccountRoutingContext & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly background?: boolean },
) {
  const eligible = input.providers.filter(
    (provider) =>
      provider.driver !== primaryDriver &&
      canAccountRun(provider, input.settings, input.projectId, options),
  );
  const searches = (input.fallbackModelSelections ?? []).flatMap((selection) => {
    const named = eligible.find((provider) => provider.instanceId === selection.instanceId);
    if (named !== undefined) {
      return [{ selection, driver: named.driver, preferNamed: true, tierDistance: 0 }];
    }
    const driver = resolveFallbackProviderDriver({
      instanceId: selection.instanceId,
      providers: input.providers,
      providerInstances: input.settings.providerInstances,
    });
    if (driver === undefined || driver === primaryDriver) return [];
    const fallbackAccount = orderProviderInstancesForFailover(
      input.settings.providerInstanceFailoverOrder,
      eligible.filter((provider) => provider.driver === driver),
    )[0];
    return fallbackAccount === undefined
      ? []
      : [
          {
            selection: { ...selection, instanceId: fallbackAccount.instanceId },
            driver,
            preferNamed: false,
            tierDistance: 0,
          },
        ];
  });
  const drivers = new Set<ProviderDriverKind>();
  const autoSearches: typeof searches = [];
  for (const provider of orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    eligible,
  )) {
    if (!providerKnowsModelRoom(provider, input) || drivers.has(provider.driver)) continue;
    drivers.add(provider.driver);
    for (const { tierDistance, ...model } of driverFailoverModels(
      input.settings,
      eligible,
      provider.driver,
      input.routingConstraints,
    )) {
      autoSearches.push({
        selection: { instanceId: provider.instanceId, ...model },
        driver: provider.driver,
        preferNamed: false,
        tierDistance,
      });
    }
  }
  return [...searches, ...autoSearches.sort((a, b) => a.tierDistance - b.tierDistance)];
}

/**
 * Accounts of other providers that can take the turn now, as selections to run it on: plan usage
 * on any of them before prepaid credits on any. Each provider runs a configured alternative or
 * its Auto model, on the named account when it is signed in to its MCP servers, else on its first
 * account, which puts accounts that must sign in to an MCP server again last.
 */
function crossProviderRoutes(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  primaryDriver: ProviderDriverKind,
  options?: { readonly allowWhenFailoverOff?: boolean },
): ReadonlyArray<{
  readonly selection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly onCredits: boolean;
  readonly tierDistance: number;
}> {
  const searches = alternateLaunches(input, primaryDriver, options).map(
    ({ selection, driver, ...search }) => ({
      ...search,
      selection,
      driver,
      accounts: accountsWithRoom({
        ...input,
        background: true,
        driver,
        model: selection.model,
        preferEarliestReset: input.scheduled === true,
      }),
    }),
  );
  return [false, true].flatMap((onCredits) =>
    searches.flatMap(({ selection, driver, preferNamed, tierDistance, accounts }) => {
      const tier = accounts.filter((account) => account.onCredits === onCredits);
      const named = preferNamed
        ? tier.find(
            (candidate) =>
              candidate.instanceId === selection.instanceId &&
              pendingSignIns(input, candidate.instanceId).length === 0,
          )
        : undefined;
      const account = named ?? tier[0];
      if (account === undefined) return [];
      const targetProvider = input.providers.find(
        (candidate) => candidate.instanceId === account.instanceId,
      );
      const targetDescriptors = targetProvider?.models.find(
        (candidate) => candidate.slug === account.model,
      )?.capabilities?.optionDescriptors;
      // A cross-provider route names its account, so it never carries an Auto flag on.
      const routedBase = pinnedModelSelection({
        ...selection,
        instanceId: account.instanceId,
        model: account.model,
      });
      const routedSelection = withModelSelectionOptions(
        routedBase,
        acceptedOptionSelections(targetDescriptors, selection.options),
      );
      return [
        {
          selection: routedSelection,
          driver,
          onCredits,
          tierDistance,
        },
      ];
    }),
  );
}

/**
 * Where a turn goes when its provider has no plan usage left, and when that comes back. Plan usage on
 * any provider beats prepaid credits (`runsOnCredits`, Codex), and other providers' credits beat
 * none; null keeps the turn. Claude's expiring API-credit grants (AB#5624) count as plan windows.
 */
function planFirstMove(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  selection: ModelSelection,
  options?: { readonly allowWhenFailoverOff?: boolean },
): { readonly selection: ModelSelection; readonly until: number } | null {
  const own = selectionAccounts(input, selection);
  if (own === null) return null;
  const planWait = waitForRoom(
    own.driver,
    own.accounts.map(({ instanceId, planEnd }) => ({ instanceId, end: planEnd })),
  );
  if (planWait === null) return null;
  const onOwnCredits = own.accounts.some((account) => account.end === null);
  const eligible = crossProviderRoutes(input, own.driver, options).filter(
    (candidate) => !(onOwnCredits && candidate.onCredits),
  );
  const picked = eligible[0];
  return picked === undefined ? null : { selection: picked.selection, until: planWait.end };
}

// A cooldown this short is cheaper to wait out than to move the thread to another account for good.
export const MIN_FAILOVER_WAIT_MS = 5 * 60_000;

function routeQueuedLaunch(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
  queue: NonNullable<LaunchInput["queue"]>,
): LaunchRoute {
  const { selection } = input;
  const current = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (!current || !input.settings.failoverLimitedThreads) return { selection, failover: null };
  const end = accountLimitEnd(current, input, selection.model);
  if (!queue.threadLimited && end === null) return { selection, failover: null };
  const blocked = { selection, failover: null, queueBlocked: true } as const;
  if (end !== null && end <= input.nowMs + MIN_FAILOVER_WAIT_MS) return blocked;
  // A refusal on this thread can precede the account-wide projection. Never select it again.
  const candidates = {
    ...input,
    background: true,
    providers: input.providers.filter((provider) =>
      supportsRuntimeMode(provider, queue.runtimeMode),
    ),
  };
  const other = accountsWithRoom({
    ...candidates,
    driver: current.driver,
    model: selection.model,
    preferEarliestReset: input.scheduled === true,
  }).find((account) => account.instanceId !== current.instanceId);
  const target = autoLimitFailoverTarget(
    { ...candidates, runtimeMode: queue.runtimeMode },
    other,
    queue,
  );
  if (!target || target.instanceId === current.instanceId) return blocked;
  const destination = candidates.providers.find(
    (provider) => provider.instanceId === target.instanceId,
  );
  return {
    selection: pinnedModelSelection(target),
    failover:
      destination?.driver === current.driver
        ? { reason: "usageLimit" }
        : { reason: "usageLimit", crossProviderFrom: current.instanceId },
  };
}

/**
 * A fresh launch whose provider has no plan usage left can use a configured or Auto alternative,
 * as `planFirstMove` orders them.
 */
export function failoverLimitedLaunch(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
): LaunchRoute {
  if (input.selection.quotaAwareAuto === true)
    return { selection: input.selection, failover: null };
  if (input.queue) return routeQueuedLaunch(input, input.queue);
  const primary = routeNamedLaunch(input);
  const backgroundDisallowed =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, primary.selection.instanceId);
  const moved = planFirstMove(input, primary.selection, {
    allowWhenFailoverOff: backgroundDisallowed,
  });
  if (moved !== null) {
    return {
      selection: moved.selection,
      failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
    };
  }
  if (!backgroundDisallowed) return primary;
  const primaryDriver = input.providers.find(
    (provider) => provider.instanceId === primary.selection.instanceId,
  )?.driver;
  if (primaryDriver === undefined) return primary;
  const picked = crossProviderRoutes(input, primaryDriver, { allowWhenFailoverOff: true })[0];
  return picked === undefined
    ? primary
    : {
        selection: picked.selection,
        failover: { reason: "usageLimit", crossProviderFrom: primary.selection.instanceId },
      };
}

function supportsRuntimeMode(
  provider: ServerProvider | undefined,
  runtimeMode: RuntimeMode | undefined,
): boolean {
  return (
    runtimeMode === undefined ||
    !provider?.supportedRuntimeModes?.length ||
    provider.supportedRuntimeModes.includes(runtimeMode)
  );
}

/**
 * Failover target for a started Auto thread whose current account/model hit a usage limit.
 * Prefers subscription plan allowance (same-provider account, then the Auto model nearest the
 * task's tier, its own provider's first when equally near) over prepaid credits, and never selects
 * a pay-per-use account.
 */
export function autoLimitFailoverTarget(
  input: AccountRoutingContext &
    McpSignIns & {
      readonly projectId: ProjectId;
      readonly selection: ModelSelection;
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
      readonly routingConstraints?: AutoRoutingConstraints | undefined;
    },
  sameProvider:
    | {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly onCredits: boolean;
      }
    | undefined,
  queue?: LaunchInput["queue"],
): ModelSelection | undefined {
  if (sameProvider !== undefined && !sameProvider.onCredits) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
      quotaAwareAuto: true,
    };
  }
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  let sameProviderAlternate:
    | { readonly selection: ModelSelection; readonly tierDistance: number }
    | undefined;
  let sameProviderAlternateCredit: ModelSelection | undefined;
  if (current !== undefined && (queue === undefined || queue.auto)) {
    const currentCanonical = canonicalModel(current, input.selection.model);
    for (const candidate of driverFailoverModels(
      input.settings,
      input.providers,
      current.driver,
      input.routingConstraints,
    )) {
      if (canonicalModel(current, candidate.model) === currentCanonical) continue;
      const accounts = accountsWithRoom({
        ...input,
        background: true,
        driver: current.driver,
        model: candidate.model,
      }).filter(
        (account) =>
          (!queue || account.instanceId !== current.instanceId) &&
          supportsRuntimeMode(
            input.providers.find((provider) => provider.instanceId === account.instanceId),
            input.runtimeMode,
          ),
      );
      const plan = accounts.find((account) => !account.onCredits);
      if (plan !== undefined) {
        const provider = input.providers.find((entry) => entry.instanceId === plan.instanceId);
        const descriptors = provider?.models.find((entry) => entry.slug === plan.model)
          ?.capabilities?.optionDescriptors;
        const base = withModelSelectionOptions(
          { instanceId: plan.instanceId, model: plan.model },
          acceptedOptionSelections(descriptors, candidate.options),
        );
        sameProviderAlternate = {
          selection: { ...base, quotaAwareAuto: true },
          tierDistance: candidate.tierDistance,
        };
        break;
      }
      if (sameProviderAlternateCredit === undefined && accounts[0] !== undefined) {
        const provider = input.providers.find(
          (entry) => entry.instanceId === accounts[0]!.instanceId,
        );
        const descriptors = provider?.models.find((entry) => entry.slug === accounts[0]!.model)
          ?.capabilities?.optionDescriptors;
        const base = withModelSelectionOptions(
          { instanceId: accounts[0]!.instanceId, model: accounts[0]!.model },
          acceptedOptionSelections(descriptors, candidate.options),
        );
        sameProviderAlternateCredit = { ...base, quotaAwareAuto: true };
      }
    }
  }
  const cross =
    current === undefined || queue?.sameDriverOnly
      ? []
      : crossProviderRoutes(
          {
            ...input,
            selection: pinnedModelSelection(input.selection),
            background: true,
          },
          current.driver,
          { allowWhenFailoverOff: true },
        ).filter((route) =>
          supportsRuntimeMode(
            input.providers.find((provider) => provider.instanceId === route.selection.instanceId),
            input.runtimeMode,
          ),
        );
  const crossPlan = cross.find((route) => !route.onCredits);
  if (
    sameProviderAlternate !== undefined &&
    sameProviderAlternate.tierDistance <= (crossPlan?.tierDistance ?? Infinity)
  ) {
    return sameProviderAlternate.selection;
  }
  if (crossPlan !== undefined) {
    return { ...crossPlan.selection, quotaAwareAuto: true };
  }
  if (sameProvider !== undefined) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
      quotaAwareAuto: true,
    };
  }
  if (sameProviderAlternateCredit !== undefined) {
    return sameProviderAlternateCredit;
  }
  return cross[0] === undefined ? undefined : { ...cross[0].selection, quotaAwareAuto: true };
}

/**
 * Earliest known reset time at which another Auto-eligible model or provider gets room for a
 * started Auto thread waiting on limits.
 */
export function nextAutoFailoverRoomAt(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
    readonly routingConstraints?: AutoRoutingConstraints | undefined;
  },
): number | null {
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  if (current === undefined) return null;
  let earliest = Infinity;
  const recordEnds = (driver: ProviderDriverKind, model: string) => {
    for (const account of accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model,
    })) {
      if (account.end === null || !Number.isFinite(account.end)) continue;
      const provider = input.providers.find((entry) => entry.instanceId === account.instanceId);
      if (!supportsRuntimeMode(provider, input.runtimeMode)) continue;
      earliest = Math.min(earliest, account.end);
    }
  };
  const currentCanonical = canonicalModel(current, input.selection.model);
  for (const candidate of driverFailoverModels(
    input.settings,
    input.providers,
    current.driver,
    input.routingConstraints,
  )) {
    if (canonicalModel(current, candidate.model) === currentCanonical) continue;
    recordEnds(current.driver, candidate.model);
  }
  for (const { selection: alternate, driver } of alternateLaunches(
    { ...input, selection: pinnedModelSelection(input.selection), background: true },
    current.driver,
    { allowWhenFailoverOff: true },
  )) {
    recordEnds(driver, alternate.model);
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/**
 * Failover target from a scheduled task's saved `fallbackModelSelections` when a zero-work run
 * hits a usage limit. Prefers subscription plan room (same-provider account, then fallbacks in
 * configured order) over prepaid credits, and never selects the exact stopped account and model.
 */
export function scheduledFallbackFailoverTarget(
  input: AccountRoutingContext &
    McpSignIns & {
      readonly projectId: ProjectId;
      readonly selection: ModelSelection;
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly fallbackModelSelections: ReadonlyArray<ModelSelection>;
    },
  sameProvider:
    | {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly onCredits: boolean;
      }
    | undefined,
  observe?: ObserveAccount,
): ModelSelection | undefined {
  if (sameProvider !== undefined && !sameProvider.onCredits) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
    };
  }
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  const currentCanonical =
    current === undefined ? input.selection.model : canonicalModel(current, input.selection.model);
  let creditFallback: ModelSelection | undefined;
  for (const fallback of input.fallbackModelSelections) {
    const named = input.providers.find((provider) => provider.instanceId === fallback.instanceId);
    const driver =
      named?.driver ??
      resolveFallbackProviderDriver({
        instanceId: fallback.instanceId,
        providers: input.providers,
        providerInstances: input.settings.providerInstances,
      });
    if (driver === undefined) continue;
    const accounts = accountsWithRoom(
      {
        ...input,
        background: true,
        driver,
        model: fallback.model,
        preferEarliestReset: true,
      },
      observe
        ? (instanceId, reason) => {
            const candidate = input.providers.find(
              (provider) => provider.instanceId === instanceId,
            );
            if (candidate?.driver === driver) observe(instanceId, reason);
          }
        : undefined,
    ).filter((account) => {
      if (
        current !== undefined &&
        driver === current.driver &&
        account.instanceId === input.selection.instanceId &&
        canonicalModel(current, account.model) === currentCanonical
      ) {
        return false;
      }
      return supportsRuntimeMode(
        input.providers.find((provider) => provider.instanceId === account.instanceId),
        input.runtimeMode,
      );
    });
    const pickFromTier = (tier: ReadonlyArray<(typeof accounts)[number]>) => {
      const preferred =
        named !== undefined
          ? tier.find(
              (candidate) =>
                candidate.instanceId === fallback.instanceId &&
                pendingSignIns(input, candidate.instanceId).length === 0,
            )
          : undefined;
      return preferred ?? tier[0];
    };
    const buildSelection = (account: (typeof accounts)[number]) => {
      const targetProvider = input.providers.find(
        (candidate) => candidate.instanceId === account.instanceId,
      );
      const targetDescriptors = targetProvider?.models.find(
        (candidate) => candidate.slug === account.model,
      )?.capabilities?.optionDescriptors;
      const routedBase = pinnedModelSelection({
        ...fallback,
        instanceId: account.instanceId,
        model: account.model,
      });
      return withModelSelectionOptions(
        routedBase,
        acceptedOptionSelections(targetDescriptors, fallback.options),
      );
    };
    const planAccount = pickFromTier(accounts.filter((account) => !account.onCredits));
    if (planAccount !== undefined) {
      return buildSelection(planAccount);
    }
    if (creditFallback === undefined) {
      const creditAccount = pickFromTier(accounts.filter((account) => account.onCredits));
      if (creditAccount !== undefined) {
        creditFallback = buildSelection(creditAccount);
      }
    }
  }
  if (sameProvider !== undefined) {
    return {
      ...input.selection,
      instanceId: sameProvider.instanceId,
      model: sameProvider.model,
    };
  }
  return creditFallback;
}

/**
 * Earliest known reset time at which a scheduled task's `fallbackModelSelections` gets room.
 */
export function nextScheduledFallbackFailoverRoomAt(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly fallbackModelSelections: ReadonlyArray<ModelSelection>;
  },
): number | null {
  const current = input.providers.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  const currentCanonical =
    current === undefined ? input.selection.model : canonicalModel(current, input.selection.model);
  let earliest = Infinity;
  for (const fallback of input.fallbackModelSelections) {
    const named = input.providers.find((provider) => provider.instanceId === fallback.instanceId);
    const driver =
      named?.driver ??
      resolveFallbackProviderDriver({
        instanceId: fallback.instanceId,
        providers: input.providers,
        providerInstances: input.settings.providerInstances,
      });
    if (driver === undefined) continue;
    for (const account of accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model: fallback.model,
    })) {
      if (account.end === null || !Number.isFinite(account.end)) continue;
      if (
        current !== undefined &&
        driver === current.driver &&
        account.instanceId === input.selection.instanceId &&
        canonicalModel(current, account.model) === currentCanonical
      ) {
        continue;
      }
      const provider = input.providers.find((entry) => entry.instanceId === account.instanceId);
      if (!supportsRuntimeMode(provider, input.runtimeMode)) continue;
      earliest = Math.min(earliest, account.end);
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export type StartedAutoRoute =
  | { readonly kind: "stay"; readonly selection: ModelSelection }
  | { readonly kind: "same_provider"; readonly selection: ModelSelection }
  | {
      readonly kind: "reroute";
      /** What the chat's own task asked Auto for. */
      readonly routingConstraints?: AutoRoutingConstraints;
    };

/**
 * Decides whether a started Auto thread's next message can stay on its current account/model,
 * move to another subscription account of the same provider, or needs full quota-aware Auto
 * re-routing across models/providers.
 */
export function startedAutoRoute(
  input: AccountRoutingContext & McpSignIns & LaunchInput,
): StartedAutoRoute {
  const owner = pinnedModelSelection(input.selection);
  const current = input.providers.find((provider) => provider.instanceId === owner.instanceId);
  if (current === undefined) return { kind: "reroute" };
  const model = runnableModel(current, { ...input, model: owner.model });
  const limited = model === null || accountLimitEnd(current, input, model) !== null;
  const onCredits = !limited && runsOnCredits(current, input, canonicalModel(current, model));
  const payPerUse = isPayPerUseAccount(current);
  const mcpPending = pendingSignIns(input, current.instanceId).length > 0;
  if (!limited && !onCredits && !payPerUse && !mcpPending) {
    return { kind: "stay", selection: owner };
  }
  const others = accountsWithRoom({
    ...input,
    background: true,
    driver: current.driver,
    model: owner.model,
    preferEarliestReset: input.scheduled === true,
  }).filter((account) => account.instanceId !== current.instanceId && !account.onCredits);
  const signedInOther = others.find(
    (account) => pendingSignIns(input, account.instanceId).length === 0,
  );
  const target = signedInOther ?? (limited || payPerUse ? others[0] : undefined);
  if (target !== undefined) {
    return {
      kind: "same_provider",
      selection: { ...owner, instanceId: target.instanceId, model: target.model },
    };
  }
  return { kind: "reroute" };
}

/** The fallback model selection, when it or another account of its provider can take the launch now. */
function fallbackLaunch(
  input: AccountRoutingContext & { readonly projectId: ProjectId; readonly background?: boolean },
  signedOut: ServerProvider,
): ModelSelection | null {
  const fallback = input.settings.fallbackModelSelection;
  if (!fallback) return null;
  const driver = resolveFallbackProviderDriver({
    instanceId: fallback.instanceId,
    providers: input.providers,
    providerInstances: input.settings.providerInstances,
  });
  if (driver === undefined) return null;
  const named = input.providers.find((candidate) => candidate.instanceId === fallback.instanceId);
  const ordered = orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.providers.filter(
      (candidate) =>
        candidate.driver === driver &&
        candidate.instanceId !== signedOut.instanceId &&
        candidate.instanceId !== fallback.instanceId &&
        !isPayPerUseAccount(candidate),
    ),
  );
  const candidates =
    named !== undefined && named.instanceId !== signedOut.instanceId && !isPayPerUseAccount(named)
      ? [named, ...ordered]
      : ordered;
  for (const provider of candidates) {
    const model = runnableModel(provider, { ...input, model: fallback.model });
    if (model === null || accountLimitEnd(provider, input, model) !== null) continue;
    const base = { ...fallback, instanceId: provider.instanceId, model };
    const descriptors = provider.models.find((entry) => entry.slug === model)?.capabilities
      ?.optionDescriptors;
    return withModelSelectionOptions(base, acceptedOptionSelections(descriptors, fallback.options));
  }
  return null;
}

export interface LaunchLimit {
  readonly instanceId: ProviderInstanceId;
  /** The provider's reset or T3's bounded hold end, as an ISO time. */
  readonly limitedUntil: string | null;
  /** How the account's prepaid credits stand; omitted when it has none T3 could spend. */
  readonly credits?: ProviderCreditUse;
}

export class UnknownAccountError extends Schema.TaggedError<UnknownAccountError>()(
  "UnknownAccountError",
  { instanceId: ProviderInstanceId },
) {}
interface UsageWait {
  readonly driver: ProviderDriverKind;
  readonly end: number;
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
}

/** When every account is limited, when the first gets room; null when one has room or none can run. */
function waitForRoom(
  driver: ProviderDriverKind,
  accounts: ReadonlyArray<{ readonly instanceId: ProviderInstanceId; readonly end: number | null }>,
): UsageWait | null {
  const ends = accounts.flatMap((account) => (account.end === null ? [] : [account.end]));
  return accounts.length === 0 || ends.length < accounts.length
    ? null
    : { driver, end: Math.min(...ends), accounts: accounts.map((account) => account.instanceId) };
}

/**
 * The accounts a thread on `selection` can start on, usage aside: where routing puts it, or with
 * switching on any account of its provider, each with when its limits end and when its plan has
 * room again.
 */
function selectionAccounts(
  input: AccountRoutingContext & LaunchInput & { readonly runtimeMode?: RuntimeMode | undefined },
  selection: ModelSelection,
) {
  const own = input.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (own === undefined) return null;
  const search = { ...input, driver: own.driver, model: selection.model, background: true };
  const accounts = input.providers.flatMap((provider) => {
    let model: string;
    let end: number | null;
    if (provider === own) {
      const selectedModel = runnableModel(own, { ...input, model: selection.model });
      if (selectedModel === null) return [];
      model = selectedModel;
      end = accountLimitEnd(own, input, model);
    } else {
      if (
        !input.settings.failoverLimitedThreads ||
        !supportsRuntimeMode(provider, input.runtimeMode)
      )
        return [];
      const admission = accountSearchEligibility(provider, search);
      if (admission.kind !== "eligible" && admission.kind !== "usage_limited") return [];
      model = admission.model;
      end = admission.limitedUntilMs;
    }
    return [
      {
        instanceId: provider.instanceId,
        end,
        planEnd: accountLimitDetail(provider, input, model, usedUpWindowEnd)?.end ?? null,
      },
    ];
  });
  return { driver: own.driver, accounts };
}

/** When the first eligible account gets room, including alternate providers if this turn can move. */
function selectionWait(
  input: AccountRoutingContext & LaunchInput,
  selection: ModelSelection,
): UsageWait | null {
  const own = selectionAccounts(input, selection);
  const blocked = own === null ? null : waitForRoom(own.driver, own.accounts);
  if (blocked === null) return null;
  const backgroundDisallowed =
    isBackgroundContext(input) &&
    !isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId);
  const waits = [blocked];
  for (const { selection: alternate, driver } of alternateLaunches(input, blocked.driver, {
    allowWhenFailoverOff: backgroundDisallowed,
  })) {
    const accounts = accountsByLimitEnd({
      ...input,
      background: true,
      driver,
      model: alternate.model,
    });
    if (accounts.length === 0) continue;
    const wait = waitForRoom(driver, accounts);
    if (wait === null) return null;
    waits.push(wait);
  }
  const first = waits.reduce((earliest, wait) => (wait.end < earliest.end ? wait : earliest));
  return { ...first, accounts: [...new Set(waits.flatMap((wait) => wait.accounts))] };
}

function launchWait(input: AccountRoutingContext & LaunchInput): UsageWait | null {
  if (input.selection.quotaAwareAuto === true) return null;
  const primary = routeNamedLaunch({ ...input, mcpSignInsNeeded: new Map() });
  return selectionWait(input, primary.selection);
}

/** The limited thread's own provider, with the first reset the thread can actually use. */
function startedThreadWait(
  input: AccountRoutingContext & LaunchInput & { readonly runtimeMode?: RuntimeMode | undefined },
) {
  const own = selectionAccounts(input, input.selection);
  return own === null ? null : waitForRoom(own.driver, own.accounts);
}

/** Delegation can use any account of the provider that can run in the project. */
function delegateWait(
  input: AccountRoutingContext & { readonly projectId: ProjectId },
  driver: ProviderDriverKind,
): UsageWait | null {
  return waitForRoom(
    driver,
    input.providers.flatMap((provider) =>
      provider.driver === driver &&
      !isPayPerUseAccount(provider) &&
      canAccountRun(provider, input.settings, input.projectId, { background: true })
        ? [
            {
              instanceId: provider.instanceId,
              end: accountLimitEnd(provider, input),
            },
          ]
        : [],
    ),
  );
}

export interface ThreadLimitStand {
  /** The provider every account of which is out of usage. */
  readonly driver: ProviderDriverKind;
  /** When the first account this thread can use gets room back, as an ISO time. */
  readonly until: string;
  /** Plan-usage accounts of other providers that can run now; spending prepaid credits is never offered. */
  readonly alternatives: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model: string;
  }>;
}

/**
 * Whether a thread has no account left on its provider and stays there until the user moves it,
 * and which accounts of other providers could take it. Null when its provider has room, when its
 * next turn moves on its own, or when usage is not what prevents the turn.
 */
export function threadLimitStand(
  input: AccountRoutingContext & {
    readonly selection: ModelSelection;
    readonly projectId: ProjectId;
    readonly autoRouted?: boolean | undefined;
  },
): ThreadLimitStand | null {
  if (input.selection.quotaAwareAuto === true || input.autoRouted === true) return null;
  const wait = startedThreadWait(input);
  if (wait === null) return null;
  const until = limitEndIso(wait.end);
  if (until === null) return null;
  const seenAlternatives = new Set<ProviderInstanceId>();
  const alternatives = crossProviderSearches(input, wait.driver).flatMap(({ selection, driver }) =>
    accountsWithRoom({
      ...input,
      mcpSignInsNeeded: new Map(),
      driver,
      model: selection.model,
    }).flatMap((account) => {
      if (account.onCredits || seenAlternatives.has(account.instanceId)) return [];
      seenAlternatives.add(account.instanceId);
      return [{ instanceId: account.instanceId, driver, model: account.model }];
    }),
  );
  return {
    driver: wait.driver,
    until,
    alternatives,
  };
}

export interface UsageBlock {
  /** The provider whose accounts are all out of usage; of several, the one that gets room last. */
  readonly driver: ProviderDriverKind;
  /** When the first of that provider's accounts gets room, as an ISO time. */
  readonly until: string | null;
  /** Every out-of-usage account that keeps the run from starting. */
  readonly accounts: ReadonlyArray<ProviderInstanceId>;
  /** Saved fallbacks that resolved to no eligible account for this check, with why. */
  readonly unresolvedFallbacks?: ReadonlyArray<ScheduledTaskRunUnresolvedFallback>;
}

interface ScheduledContinuation {
  readonly runtimeMode?: RuntimeMode;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
}

interface ScheduledUsageRequest {
  readonly selection: ModelSelection | null;
  readonly projectId: ProjectId;
  readonly delegates: ReadonlyArray<ProviderDriverKind>;
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
  readonly requesterThreadId?: ThreadId;
  readonly continuation?: ScheduledContinuation & {
    readonly currentInstanceId: ProviderInstanceId | null;
  };
  readonly cachedOnly?: boolean;
}

function scheduledContinuationTarget(
  input: AccountRoutingContext & McpSignIns & LaunchInput & ScheduledContinuation,
): ModelSelection | undefined {
  if (!input.settings.failoverLimitedThreads) return undefined;
  const { instanceId, model } = input.selection;
  const source = input.providers.find((entry) => entry.instanceId === instanceId);
  if (source === undefined || accountLimitEnd(source, input, model) === null) return undefined;
  const sibling = accountsWithRoom({
    ...input,
    background: true,
    driver: source.driver,
    model,
    preferEarliestReset: true,
  }).find(
    (account) =>
      account.instanceId !== instanceId &&
      supportsRuntimeMode(
        input.providers.find((entry) => entry.instanceId === account.instanceId),
        input.runtimeMode,
      ),
  );
  return scheduledFallbackFailoverTarget(
    { ...input, fallbackModelSelections: input.fallbackModelSelections ?? [] },
    sibling,
  );
}

function continuationWait(input: AccountRoutingContext & LaunchInput & ScheduledContinuation) {
  const wait = startedThreadWait(input);
  if (wait === null) return null;
  let end = wait.end;
  const fallbacks = input.fallbackModelSelections;
  if (input.settings.failoverLimitedThreads && fallbacks?.length) {
    if (scheduledContinuationTarget({ ...input, mcpSignInsNeeded: new Map() }) !== undefined)
      return null;
    const reset = nextScheduledFallbackFailoverRoomAt({
      ...input,
      fallbackModelSelections: fallbacks,
    });
    if (reset !== null) end = Math.min(end, reset);
  }
  return Number.isFinite(end) ? { ...wait, end } : null;
}

/**
 * Why a run should not start now: every account a new thread on `selection` could start on, or
 * every account of a provider it delegates to, is out of usage. Null when it can start, or when
 * no account could run it at all, which is not a usage limit. A continuation uses the resolved
 * account of the existing thread. A null selection judges only the delegates.
 */
export function usageBlock(
  input: AccountRoutingContext &
    ScheduledUsageRequest & {
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    },
): UsageBlock | null {
  const waits = [
    input.selection === null || input.selection.quotaAwareAuto
      ? null
      : input.continuation === undefined
        ? launchWait({ ...input, selection: input.selection })
        : continuationWait({ ...input, ...input.continuation, selection: input.selection }),
    ...scheduledWorkflowParticipants(input.delegates).map(({ targets }) =>
      delegateWait(input, targets[0].driverKind),
    ),
  ].filter((wait) => wait !== null);
  if (waits.length === 0) return null;
  const last = waits.reduce((latest, wait) => (wait.end > latest.end ? wait : latest));
  const unresolvedFallbacks = unresolvedFallbackSelections(input);
  return {
    driver: last.driver,
    until: limitEndIso(last.end),
    accounts: [...new Set(waits.flatMap((wait) => wait.accounts))],
    ...(unresolvedFallbacks.length > 0 ? { unresolvedFallbacks } : {}),
  };
}

/** A limited account's usage is read again at most this often, so a limit that ended early frees it. */
const USAGE_PROBE_INTERVAL_MS = 60 * 60_000;
/**
 * A held Codex account is read this long after its refusal and as often after, since Codex says
 * whether the account may be used again, as after a banked reset.
 */
const ALLOWED_PROBE_INTERVAL_MS = 10 * 60_000;
/** How often the held accounts are listed to find the ones due a read. */
const HOLD_RELEASE_SCAN_MS = 60_000;

/** Whether a fresh reading frees a held account. */
type ReadingFrees = (provider: ServerProvider, nowMs: number) => boolean;
/** The ten-minute Codex path frees only on Codex's explicit yes; silence leaves the hourly path. */
const providerAllows: ReadingFrees = (provider) => provider.usageLimits?.usageAllowed === true;
const usageHasRoom: ReadingFrees = (provider, nowMs) => {
  if (isPayPerUseAccount(provider)) return false;
  const limits = provider.usageLimits;
  const readAt = fullReadAt(limits);
  if (!limits || !readAt) return false;
  if (limits.usageAllowed !== undefined) return limits.usageAllowed;
  // A partial window published after the full read cannot clear a persisted refusal.
  return (
    limits.windows.some((window) => usageWindowAppliesToModel(provider, window, null)) &&
    limits.windows.every((window) => (window.observedAt ?? readAt) === readAt) &&
    exhaustedUsageWindow(provider, nowMs) === undefined
  );
};

/** The thread new work is for, which decides whether the prepaid credits the user allowed apply. */
interface CreditRequest {
  readonly requesterThreadId?: ThreadId | undefined;
}

/** Why a turn may not start on an account: it would spend prepaid credits the user did not allow. */
export type CreditRefusal =
  | { readonly credits: "unverified" }
  | {
      readonly credits: Exclude<PrepaidCreditSpend.CreditGrantState, "granted">;
      /** When the plan usage it would run on comes back. */
      readonly limitedUntil: string;
    };

/** A turn running on prepaid credits its allowance no longer lets it spend. */
export interface CreditOverrun {
  readonly run: OrchestrationV2Run;
  readonly refusal: CreditRefusal;
}

/** What a turn refused or stopped for a credit refusal tells the user. */
export function creditRefusalMessage(refusal: CreditRefusal): string {
  if (refusal.credits === "unverified")
    return "Codex could not verify this account's current plan allowance and prepaid balance. Retry after the account's usage refreshes.";
  const used = `This account's plan usage is used up until ${refusal.limitedUntil}, and work on it now would spend its prepaid credits.`;
  switch (refusal.credits) {
    case "not_enabled":
      return `${used} Spending them is off. Only you can turn it on, with Spend prepaid credits in Settings → Providers & models.`;
    case "out_of_scope":
      return `${used} You allowed them only for other threads' work.`;
    case "cap_reached":
      return `${used} The credits you allowed it are spent. Only you can raise the cap, in Settings → Providers & models.`;
  }
}

export class AccountRouting extends Context.Service<
  AccountRouting,
  {
    /** The account and model a pinned selection's next turn runs on (`routeAccount`). */
    readonly route: (
      input: {
        readonly selection: ModelSelection;
        readonly projectId: ProjectId;
        readonly currentInstanceId: ProviderInstanceId | null;
        readonly currentHoldsThinking?: boolean | undefined;
        readonly scheduled?: boolean;
        readonly background?: boolean | undefined;
        readonly observe?: ObserveAccount;
        readonly scheduledContinuation?: ScheduledContinuation;
      } & CreditRequest,
    ) => Effect.Effect<ModelSelection>;
    /** Accounts and observations available for a fresh quota-aware selection at its destination. */
    readonly quotaCandidateContext: (
      input: AutoQuotaCandidateRequest,
    ) => Effect.Effect<
      AutoQuotaCandidateContext,
      ServerSettingsError | ProjectionStore.ProjectionStoreV2Error
    >;
    /**
     * Subscription accounts that can run this model: plan usage before prepaid credits, signed-in
     * MCP before pending sign-in, then healthy with live usage, unread, and soft-draining; within
     * each tier, remaining headroom, soonest weekly reset, and saved failover order. Lists MCP first.
     */
    readonly accountsWithRoom: (
      input: {
        readonly driver: ProviderDriverKind;
        readonly projectId: ProjectId;
        readonly model: string;
        readonly background?: boolean | undefined;
        readonly funding?: "verified";
        /** The destination directory of the actual launch, including a worktree. */
        readonly cwd?: string;
      } & CreditRequest,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
        readonly mcpSignInsNeeded: ReadonlyArray<string>;
        /** New work on it spends the prepaid credits the user turned on, not plan usage. */
        readonly onCredits: boolean;
      }>
    >;
    /** Account-wide usage limits for the requester's new work, ending at the provider reset or T3 hold end. */
    readonly limits: (input?: CreditRequest) => Effect.Effect<{
      readonly accounts: ReadonlyMap<ProviderInstanceId, string | null>;
      /** Accounts in `accounts` whose end is T3's guess, not a reset the provider read. */
      readonly estimated: ReadonlySet<ProviderInstanceId>;
      readonly models: ReadonlyMap<ProviderInstanceId, ReadonlySet<string>>;
      /** How each account's prepaid credits stand for this work; absent for accounts without any. */
      readonly credits: ReadonlyMap<ProviderInstanceId, ProviderCreditUse>;
      /** What the user allowed each account to spend of its prepaid credits, and what is left. */
      readonly grants: ReadonlyMap<ProviderInstanceId, ProviderCreditGrant>;
    }>;
    /**
     * Ends the recorded holds of an account, so its next turn tries it again, and says whether the
     * requester's new work can start on it now: a used-up plan still holds it unless the work may
     * spend the prepaid credits the user allowed. A refusal after this holds it again.
     */
    readonly retryAccount: (
      instanceId: ProviderInstanceId,
      request?: CreditRequest,
    ) => Effect.Effect<
      ProviderRetryUsageLimitResult,
      UnknownAccountError | ApiCreditRecovery.ApiCreditRecoveryError
    >;
    /**
     * Why a turn of this thread may not start on the account: its plan usage for `model` is used
     * up, so it would spend prepaid credits the user did not allow it; null when it may start.
     * Judged from a reading of the account no older than CREDIT_READING_MAX_AGE_MS.
     */
    readonly creditRefusal: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
    }) => Effect.Effect<CreditRefusal | null>;
    /** What judges the prepaid credits the user allowed for this thread's work, as every launch reads it. */
    readonly creditAccess: (
      requesterThreadId: ThreadId,
    ) => Effect.Effect<PrepaidCreditSpend.CreditAccess>;
    /**
     * The turns running or waiting on accounts whose plan usage is used up that the current
     * readings no longer let spend prepaid credits: spending is off, the allowance leaves their
     * thread out, or the count reached the cap.
     */
    readonly creditOverruns: Effect.Effect<ReadonlyArray<CreditOverrun>>;
    /** `threadLimitStand` for a stored thread, judged as every launch judges usage; null when it is not limited. */
    readonly threadLimitStand: (threadId: ThreadId) => Effect.Effect<ThreadLimitStand | null>;
    /** The accounts `retryAccount` can release, and the ones ChatGPT's app cap stopped. */
    readonly holds: Effect.Effect<ReadonlyArray<ProviderUsageHold>>;
    /** The usage-limited account a new thread on `selection` would start on, or null if it has room. */
    readonly launchLimit: (
      input: {
        readonly selection: ModelSelection;
        readonly projectId: ProjectId;
        readonly allowFailover?: boolean;
        readonly background?: boolean | undefined;
      } & CreditRequest,
    ) => Effect.Effect<LaunchLimit | null>;
    /**
     * The account a new thread starts on, and why, when its named one is out of plan usage, signed
     * out, or must sign in to an MCP server again. Lists MCP servers first (bounded wait), so a
     * machine no client polls sees fresh sign-in state. Auto selections stay as they are.
     */
    readonly failoverLaunch: (
      input: LaunchInput &
        CreditRequest & {
          readonly discoverMcpSignIns?: boolean;
        },
    ) => Effect.Effect<LaunchRoute>;
    /**
     * Checks whether a started Auto thread's current account still has subscription plan room,
     * can move to another account of the same provider, or needs Auto to re-route it elsewhere.
     */
    readonly routeStartedAuto?: (
      input: LaunchInput & CreditRequest,
    ) => Effect.Effect<StartedAutoRoute>;
    /**
     * `usageBlock` for a scheduled occurrence. The usage of each account in the way is read again
     * first, at most once an hour per account, and a reading that shows room lifts its recorded
     * holds. A failed check returns null, so it never keeps a task from running.
     */
    readonly scheduledRunBlock: (input: ScheduledUsageRequest) => Effect.Effect<UsageBlock | null>;
    /** Saved fallbacks that resolve to no eligible subscription account on this machine, with why. */
    readonly unresolvedFallbacks?: (input: {
      readonly projectId: ProjectId;
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
      readonly background?: boolean | undefined;
      readonly scheduled?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<ScheduledTaskRunUnresolvedFallback>>;
    /**
     * Reads the usage of each held Codex account at most every 10 minutes, and lifts its holds as
     * soon as Codex says the account may be used again. True when it lifted one. A failed read
     * leaves the hold to its reset.
     */
    readonly releaseAllowedHolds: Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/AccountRouting") {}

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

// The instance's own CODEX_HOME is the login home when no home path is set.
const codexSignIn = (instance: ProviderInstanceConfig | undefined, platform: NodeJS.Platform) =>
  Option.match(decodeCodexSettings(instance?.config ?? {}), {
    onNone: () => "",
    onSome: (codex) =>
      JSON.stringify([
        codex.setupMode === "managed",
        codex.privateLogin === true,
        codex.homePath,
        codex.shadowHomePath,
        instance?.environment?.findLast(
          (variable) =>
            mergedProviderInstanceEnvironmentName(variable.name, platform) === "CODEX_HOME",
        )?.value ?? null,
      ]),
  });

/** Codex accounts whose settings moved them to another login, which no refusal of the old one binds. */
export function codexSignInChanges(
  previous: ProviderInstanceConfigMap,
  current: ProviderInstanceConfigMap,
  platform: NodeJS.Platform,
): Array<ProviderInstanceId> {
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])].flatMap((key) => {
    const id = ProviderInstanceId.make(key);
    const before = Object.hasOwn(previous, id) ? previous[id] : undefined;
    const after = Object.hasOwn(current, id) ? current[id] : undefined;
    if (before?.driver !== CODEX_DRIVER && after?.driver !== CODEX_DRIVER) return [];
    return codexSignIn(before, platform) === codexSignIn(after, platform) ? [] : [id];
  });
}
const USAGE_PROBE_TIMEOUT = "20 seconds";
// Codex spends credits as soon as the plan runs out, so a turn start does not trust an older reading.
const CREDIT_READING_MAX_AGE_MS = 2 * 60_000;

function creditObservationFresh(at: string | undefined, nowMs: number): boolean {
  const age = nowMs - Date.parse(at ?? "");
  return age >= 0 && age <= CREDIT_READING_MAX_AGE_MS;
}

/** A Codex account with prepaid credits whose reading is too old to judge spending them from. */
function creditReadingIsStale(provider: ServerProvider | undefined, model: string, nowMs: number) {
  if (
    !provider?.usageLimits ||
    !canSpendCodexPlanCredits(provider) ||
    codexCreditStanding(provider, nowMs) === null
  )
    return false;
  const limits = provider.usageLimits;
  const full = fullReadAt(limits);
  const relevant = limits.windows.filter(
    (window) =>
      window.id === "individual" ||
      usageWindowAppliesToModel(provider, window, canonicalModel(provider, model)),
  );
  return [full, creditsReadAt(limits), ...relevant.map((window) => window.observedAt ?? full)].some(
    (at) => !creditObservationFresh(at, nowMs),
  );
}
const MCP_LIST_CONCURRENCY = 4;

/**
 * The MCP sign-ins each account that account switching could pick still needs. `discover` reads a
 * list no older than MCP_LIST_MAX_AGE and lists again when there is none, waiting a bounded time,
 * for launches; `loaded` only reads what a list already found, for paths that must not wait or
 * start a provider. Routing only steers, so an account whose servers cannot be read is left out.
 */
export const readMcpSignIns = Effect.fn("AccountRouting.readMcpSignIns")(function* (
  mcp: ProviderMcp.ProviderMcp["Service"],
  input: {
    readonly settings: Pick<ServerSettingsValue, "failoverLimitedThreads">;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly nowMs: number;
    readonly mode: "discover" | "loaded";
    readonly automatic?: boolean;
    /** Only this provider's accounts, when the choice is among them. */
    readonly driver?: ProviderDriverKind;
  },
) {
  if (
    !input.automatic &&
    !input.settings.failoverLimitedThreads &&
    !input.providers.some(
      (provider) =>
        isPayPerUseAccount(provider) &&
        (input.driver === undefined || provider.driver === input.driver),
    )
  )
    return new Map<ProviderInstanceId, Array<string>>();
  const servers = (instanceId: ProviderInstanceId) =>
    input.mode === "loaded"
      ? mcp.listLoaded(instanceId, ProviderMcp.MCP_LIST_MAX_AGE)
      : mcp.discover(instanceId);
  const accounts = input.providers.filter(
    (provider) =>
      (input.automatic || providerKnowsModelRoom(provider, input)) &&
      (input.driver === undefined || provider.driver === input.driver) &&
      ProviderMcp.canListMcpServers(provider, input.nowMs),
  );
  const found = yield* Effect.forEach(
    accounts,
    (provider) =>
      servers(provider.instanceId).pipe(
        Effect.map(
          Option.map(
            (listed) =>
              [
                provider.instanceId,
                listed.filter(ProviderMcp.needsMcpSignIn).map((server) => server.name),
              ] as const,
          ),
        ),
      ),
    { concurrency: MCP_LIST_CONCURRENCY },
  );
  return new Map(
    found.flatMap((entry) =>
      Option.isSome(entry) && entry.value[1].length > 0 ? [entry.value] : [],
    ),
  );
});

export const layer = Layer.effect(
  AccountRouting,
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const mcp = yield* ProviderMcp.ProviderMcp;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const platform = yield* HostProcess.Platform;
    const apiRecovery = yield* Effect.serviceOption(ApiCreditRecovery.ApiCreditRecovery);
    // Without a database nothing is counted against a cap, so no account spends prepaid credits.
    const ledger = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const logCreditSpendFailure = Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.account-routing.credit-spend-failed", { cause }),
    );
    // Forgets the count of every allowance the user removed, and counts a new one from now.
    const settleCreditGrants = (settings: LimitInput["settings"]) =>
      ledger === undefined
        ? Effect.void
        : PrepaidCreditSpend.forgetUngrantedSpend(ledger, settings).pipe(
            Effect.andThen(providerRegistry.getProviders),
            Effect.flatMap((providers) =>
              PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings),
            ),
            logCreditSpendFailure,
          );
    if (ledger !== undefined) {
      // An allowance removed while the server was down starts again from zero.
      yield* PrepaidCreditSpend.ensureCreditSpendTable(ledger).pipe(
        Effect.andThen(serverSettings.getSettings),
        Effect.flatMap(settleCreditGrants),
        logCreditSpendFailure,
      );
      // Decisions count the reading they use; this counts the readings between them too.
      yield* forkParked(
        Stream.runForEach(providerRegistry.streamChanges, (providers) =>
          serverSettings.getSettings.pipe(
            Effect.flatMap((settings) =>
              PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings),
            ),
            logCreditSpendFailure,
          ),
        ),
      );
    }
    let instances = (yield* serverSettings.getSettings.pipe(Effect.orDie)).providerInstances;
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const changed = codexSignInChanges(instances, settings.providerInstances, platform);
        instances = settings.providerInstances;
        return Effect.forEach(
          changed,
          (instanceId) =>
            DateTime.now.pipe(
              Effect.flatMap((now) => projections.liftUsageLimitHolds(instanceId, now)),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.account-routing.sign-in-lift-failed", {
                  instanceId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ).pipe(Effect.andThen(settleCreditGrants(settings)));
      }),
    );
    const readCreditAccess = Effect.fn("AccountRouting.readCreditAccess")(
      function* (
        settings: LimitInput["settings"],
        providers: ReadonlyArray<ServerProvider>,
        requesterThreadId: ThreadId | undefined,
        previewAtMs?: number,
      ) {
        const grants = PrepaidCreditSpend.creditGrants(settings);
        if (grants.size === 0 || ledger === undefined) return PrepaidCreditSpend.NO_CREDIT_ACCESS;
        const preview =
          previewAtMs === undefined
            ? undefined
            : providers.filter((provider) =>
                creditObservationFresh(creditsReadAt(provider.usageLimits), previewAtMs),
              );
        if (preview === undefined)
          yield* PrepaidCreditSpend.recordCreditBalances(ledger, providers, settings);
        const scoped = [...grants.values()].some((grant) => grant.threadIds !== undefined);
        return {
          spent: yield* PrepaidCreditSpend.readCreditSpend(ledger, preview),
          requesters:
            requesterThreadId === undefined
              ? []
              : scoped
                ? yield* PrepaidCreditSpend.requesterThreads(
                    projections.getThreadShell,
                    requesterThreadId,
                  )
                : [requesterThreadId],
        } satisfies PrepaidCreditSpend.CreditAccess;
      },
      // Credits are money: when the count or the requester cannot be read, nothing spends them.
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.account-routing.credit-access-unavailable", {
              cause,
            }).pipe(Effect.as(PrepaidCreditSpend.NO_CREDIT_ACCESS)),
          ),
        ),
    );
    // Limits only steer and warn; a failed read leaves every account usable.
    const readLimits = (now: DateTime.Utc, providers: ReadonlyArray<ServerProvider>) =>
      projections.getUsageLimitedProviderInstances(now, runLiftsScope(providers)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.account-routing.limits-unavailable", {
            cause,
          }).pipe(
            Effect.as(
              new Map<ProviderInstanceId, ReadonlyArray<ProjectionStore.RecordedUsageLimit>>(),
            ),
          ),
        ),
      );
    const readUsageBlock = Effect.fn("AccountRouting.readUsageBlock")(function* (
      input: ScheduledUsageRequest & { readonly background: true; readonly scheduled: true },
    ) {
      const now = yield* DateTime.now;
      const providers = yield* providerRegistry.getProviders;
      const recordedLimits = yield* readLimits(now, providers);
      const settings = yield* serverSettings.getSettings;
      const context = {
        ...input,
        settings,
        providers,
        recordedLimits,
        nowMs: DateTime.toEpochMillis(now),
        creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
      };
      const named = providers.find((entry) => entry.instanceId === input.selection?.instanceId);
      const selection =
        input.selection !== null &&
        input.continuation !== undefined &&
        named !== undefined &&
        isPayPerUseAccount(named)
          ? routeAccount({
              ...context,
              ...input.continuation,
              selection: input.selection,
              mcpSignInsNeeded: yield* readMcpSignIns(mcp, { ...context, mode: "loaded" }),
            })
          : input.selection;
      const block = usageBlock({ ...context, selection });
      return { block, providers, recordedLimits };
    });
    const probedAt = yield* Ref.make(new Map<ProviderInstanceId, number>());
    // Only a full read after the last refusal can say it no longer holds; a streamed update moves
    // `checkedAt` without reading the permission. A wrong lift costs one refused turn an hour. The
    // provider's own answer outranks its percentages, and the lift ends at the read, so a refusal
    // recorded after it still holds.
    const probeAccount = Effect.fn("AccountRouting.probeAccount")(
      function* (instanceId: ProviderInstanceId, lastRefusedAtMs: number, frees: ReadingFrees) {
        const providers = yield* providerRegistry
          .refreshInstance(instanceId)
          .pipe(Effect.timeout(USAGE_PROBE_TIMEOUT));
        const provider = providers.find((entry) => entry.instanceId === instanceId);
        const usage = provider?.usageLimits;
        const readAtMs = Date.parse(fullReadAt(usage) ?? "");
        if (
          provider === undefined ||
          usage === undefined ||
          usage.unavailable !== undefined ||
          !(readAtMs > lastRefusedAtMs) ||
          !frees(provider, DateTime.toEpochMillis(yield* DateTime.now))
        ) {
          return false;
        }
        yield* projections.liftUsageLimitHolds(instanceId, DateTime.makeUnsafe(readAtMs));
        yield* Effect.logInfo("orchestration-v2.account-routing.probe-found-room", { instanceId });
        return true;
      },
      (effect, instanceId) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.account-routing.probe-failed", {
              instanceId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
    );
    const creditReads = yield* KeyedLock.make<ProviderInstanceId>();
    // Guarded by `creditReads`: when each account's last read for a turn start began.
    const creditReadStartedAt = new Map<ProviderInstanceId, number>();
    // The readings, with this account's read again when older than CREDIT_READING_MAX_AGE_MS. A
    // failed read leaves the old one; creditOverruns then stops a turn once a reading shows it
    // spending credits it may not.
    const readCreditsFresh = Effect.fn("AccountRouting.readCreditsFresh")(function* (
      instanceId: ProviderInstanceId,
      model: string,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const providers = yield* providerRegistry.getProviders;
      if (
        !creditReadingIsStale(
          providers.find((entry) => entry.instanceId === instanceId),
          model,
          nowMs,
        )
      )
        return providers;
      return yield* creditReads.withLock(
        instanceId,
        Effect.gen(function* () {
          // Turns that start together wait for one read, failed or not.
          if ((creditReadStartedAt.get(instanceId) ?? -Infinity) >= nowMs)
            return yield* providerRegistry.getProviders;
          creditReadStartedAt.set(instanceId, DateTime.toEpochMillis(yield* DateTime.now));
          return yield* providerRegistry.refreshInstance(instanceId).pipe(
            Effect.timeout(USAGE_PROBE_TIMEOUT),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.credit-read-failed", {
                instanceId,
                cause,
              }).pipe(Effect.andThen(providerRegistry.getProviders)),
            ),
          );
        }),
      );
    });
    // Why this thread's work on `model` may not spend the account's prepaid credits, judged from
    // these readings; null while the plan has room or there are no credits, as the provider decides.
    const judgeCredits = Effect.fn("AccountRouting.judgeCredits")(function* (input: {
      readonly settings: LimitInput["settings"];
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly provider: ServerProvider;
      readonly threadId: ThreadId;
      readonly model: string;
      readonly nowMs: number;
    }) {
      const { provider, nowMs } = input;
      if (provider.usageLimits === undefined || !canSpendCodexPlanCredits(provider)) return null;
      const window = exhaustedUsageWindow(provider, nowMs, canonicalModel(provider, input.model));
      if (window === undefined || codexCreditStanding(provider, nowMs) !== "usable") return null;
      const state = PrepaidCreditSpend.creditGrantState(
        input.settings,
        provider.instanceId,
        yield* readCreditAccess(input.settings, input.providers, input.threadId),
      );
      return state === "granted"
        ? null
        : ({
            credits: state,
            limitedUntil: DateTime.formatIso(
              DateTime.makeUnsafe(usageWindowLimitEnd(provider.usageLimits, window)),
            ),
          } satisfies CreditRefusal);
    });
    const releaseScannedAt = yield* Ref.make(-Infinity);
    return {
      releaseAllowedHolds: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const scan = yield* Ref.modify(releaseScannedAt, (last) =>
          nowMs - last >= HOLD_RELEASE_SCAN_MS ? [true, nowMs] : [false, last],
        );
        if (!scan) return false;
        const providers = yield* providerRegistry.getProviders;
        const recorded = yield* readLimits(now, providers);
        // ChatGPT's app cap is not ordinary usage, so its holds keep the hourly path.
        const held = providers.flatMap((provider) => {
          const refusals = recorded.get(provider.instanceId) ?? [];
          return provider.enabled &&
            provider.driver === CODEX_DRIVER &&
            refusals.length > 0 &&
            refusals.every(
              (refusal) => refusal.appCap === undefined && refusal.authRefreshFailure === undefined,
            )
            ? [
                {
                  instanceId: provider.instanceId,
                  lastRefusedAtMs: Math.max(
                    ...refusals.map((refusal) => Date.parse(refusal.refusedAt)),
                  ),
                },
              ]
            : [];
        });
        const due = yield* Ref.modify(probedAt, (probed) => {
          const accounts = held.filter(
            ({ instanceId, lastRefusedAtMs }) =>
              nowMs - Math.max(lastRefusedAtMs, probed.get(instanceId) ?? -Infinity) >=
              ALLOWED_PROBE_INTERVAL_MS,
          );
          if (accounts.length === 0) return [accounts, probed] as const;
          const next = new Map(probed);
          for (const { instanceId } of accounts) next.set(instanceId, nowMs);
          return [accounts, next] as const;
        });
        const found = yield* Effect.forEach(
          due,
          ({ instanceId, lastRefusedAtMs }) =>
            probeAccount(instanceId, lastRefusedAtMs, providerAllows),
          { concurrency: "unbounded" },
        );
        return found.some(Boolean);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.account-routing.hold-release-failed", {
            cause,
          }).pipe(Effect.as(false)),
        ),
        Effect.withSpan("AccountRouting.releaseAllowedHolds"),
      ),
      scheduledRunBlock: Effect.fn("AccountRouting.scheduledRunBlock")(
        function* (input) {
          const scheduledInput = { ...input, background: true, scheduled: true } as const;
          const read = yield* readUsageBlock(scheduledInput);
          if (read.block === null || input.cachedOnly) return read.block;
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const probeable = read.block.accounts.flatMap((instanceId) => {
            const usage = read.providers.find(
              (provider) => provider.instanceId === instanceId,
            )?.usageLimits;
            if (usage === undefined || usage.unavailable?.reason === "unsupported") return [];
            const lastRefusedAtMs = Math.max(
              -Infinity,
              ...(read.recordedLimits.get(instanceId) ?? []).map((refusal) =>
                Date.parse(refusal.refusedAt),
              ),
            );
            return [{ instanceId, lastRefusedAtMs }];
          });
          const due = yield* Ref.modify(probedAt, (probed) => {
            const accounts = probeable.filter(
              ({ instanceId, lastRefusedAtMs }) =>
                nowMs - Math.max(lastRefusedAtMs, probed.get(instanceId) ?? -Infinity) >=
                USAGE_PROBE_INTERVAL_MS,
            );
            if (accounts.length === 0) return [accounts, probed] as const;
            const next = new Map(probed);
            for (const { instanceId } of accounts) next.set(instanceId, nowMs);
            return [accounts, next] as const;
          });
          const found = yield* Effect.forEach(
            due,
            ({ instanceId, lastRefusedAtMs }) =>
              probeAccount(instanceId, lastRefusedAtMs, usageHasRoom),
            { concurrency: "unbounded" },
          );
          return found.some(Boolean) ? (yield* readUsageBlock(scheduledInput)).block : read.block;
        },
        // Skipping only saves usage; without the check the task runs as it always did.
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.scheduled-run-block-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      unresolvedFallbacks: Effect.fn("AccountRouting.unresolvedFallbacks")(
        function* (input) {
          if (!input.fallbackModelSelections?.length) return [];
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          return unresolvedFallbackSelections({
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
          });
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.unresolved-fallbacks-failed", {
                cause,
              }).pipe(Effect.as([] as ReadonlyArray<ScheduledTaskRunUnresolvedFallback>)),
            ),
          ),
      ),
      quotaCandidateContext: Effect.fn("AccountRouting.quotaCandidateContext")(function* (input) {
        const settings = yield* serverSettings.getSettings;
        const targets = input.seats.flatMap((seat) => {
          if (seat.targets) return Array.from(seat.targets);
          const pin = settings.delegatedTaskModelSelections[seat.role ?? "general"];
          return pin && !pin.quotaAwareAuto
            ? [{ providerInstanceId: pin.instanceId, model: pin.model }]
            : [];
        });
        const catalog = (provider: ServerProvider) => {
          const bySlug = new Map(provider.models.map((model) => [model.slug, model]));
          const allowed = (slug: string) => {
            const model = bySlug.get(slug);
            return (
              !!model &&
              (provider.auth.fundingScope === "workspace"
                ? model.funding !== "metered" && model.funding !== "unknown"
                : (model.funding ?? provider.auth.funding) === "included")
            );
          };
          const models = new Set<string>();
          const groups: ModelSelection[][] = [];
          const addProfiles = (
            options: ModelSelection["options"],
            accepts?: typeof input.acceptsSelection,
          ) => {
            const profiles = resolveQuotaAwareAutoProfiles(
              provider,
              allowed,
              options,
              input.includeTierAlternatives,
            ).filter((profile) => !accepts || accepts(provider, profile));
            if (profiles.length) groups.push(profiles);
            for (const profile of profiles) models.add(profile.model);
            return profiles[0];
          };
          const required = addProfiles(input.requiredOptions, input.acceptsSelection);
          const standard = input.seats.length ? addProfiles([]) : undefined;
          const base = standard ?? required;
          const named = new Set<string>();
          for (const target of targets) {
            if (
              target.environmentId ||
              (target.driverKind && target.driverKind !== provider.driver) ||
              (target.providerInstanceId && target.providerInstanceId !== provider.instanceId)
            )
              continue;
            if (target.model) {
              if (allowed(target.model)) {
                models.add(target.model);
                named.add(target.model);
              }
            } else if (target.options?.length) {
              const providerOptionIds = provider.models.flatMap(
                (m) => m.capabilities?.optionDescriptors ?? [],
              );
              const targetOptions = withLegacyThinkingLevelOption(
                providerOptionIds,
                target.options,
              );
              addProfiles(targetOptions);
              if (input.requiredOptions?.length) {
                const requiredOptions = withLegacyThinkingLevelOption(
                  providerOptionIds,
                  input.requiredOptions,
                );
                addProfiles([
                  ...new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o])).values(),
                ]);
              }
            }
          }
          return { provider, base, models, groups, named, bySlug };
        };
        const configured = (provider: ServerProvider) =>
          !isPayPerUseAccount(provider) &&
          input.registered.has(provider.instanceId) &&
          (input.acceptsAccount?.(provider) ?? true) &&
          resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId) &&
          (!input.background || isProviderInstanceBackgroundAllowed(settings, provider.instanceId));
        const local = (provider: ServerProvider) =>
          configured(provider) && isAccountReady(provider);
        const unverifiedCatalogs = new Set<ProviderInstanceId>();
        const workspaceCatalogs = Effect.fn("AccountRouting.workspaceCatalogs")(function* (
          rows: ReadonlyArray<ServerProvider>,
          cachedOnly: boolean,
          refresh?: ProviderInstanceId,
        ) {
          const read = providerRegistry.autoWorkspaceModels;
          const cwd = input.cwd;
          if (!read) return rows;
          return yield* Effect.forEach(
            rows,
            (provider) =>
              local(provider)
                ? read({
                    provider,
                    cwd,
                    cachedOnly: cachedOnly && provider.instanceId !== refresh,
                  }).pipe(
                    Effect.map((models) => {
                      if (models === undefined) return provider;
                      if (models === null || models.some((model) => model.funding === "unknown"))
                        unverifiedCatalogs.add(provider.instanceId);
                      else unverifiedCatalogs.delete(provider.instanceId);
                      return { ...provider, models: models ?? [] };
                    }),
                  )
                : Effect.succeed(provider),
            { concurrency: 4 },
          );
        });
        let snapshots = yield* providerRegistry.getProviders;
        const started = DateTime.toEpochMillis(yield* DateTime.now);
        const observe = providerRegistry.observeAutoStartAccount;
        if (!input.cachedOnly && observe) {
          // A failed status probe can hide an account from the usage and funding reads below.
          const recheck = snapshots.filter(
            (provider) =>
              configured(provider) &&
              provider.enabled &&
              provider.installed &&
              (input.refreshUnavailable || isProviderAvailable(provider)) &&
              (!isAccountReady(provider) || provider.auth.status === "unknown") &&
              (!usageObservationFresh(provider.checkedAt, started) ||
                (input.retrying && provider.auth.status === "unknown")),
          );
          if (recheck.length > 0) {
            // A candidate must not hold up ready accounts for the full turn-start probe budget.
            yield* Effect.forEach(
              recheck,
              (provider) => observe(provider.instanceId).pipe(Effect.timeoutOption("8 seconds")),
              { concurrency: 4, discard: true },
            );
            snapshots = yield* providerRegistry.getProviders;
          }
        }
        const initial = yield* workspaceCatalogs(
          snapshots,
          input.cachedOnly === true,
          input.refreshWorkspaceInstanceId,
        );
        const availableById = new Map(
          initial.map((provider) => [provider.instanceId, catalog(provider).models]),
        );
        const providers = input.cachedOnly
          ? initial
          : yield* providerRegistry
              .refreshUsageIfStale({
                instanceIds: initial
                  .filter(local)
                  .filter((p) => availableById.get(p.instanceId)!.size > 0)
                  .map((p) => p.instanceId),
                waitMs: input.refreshUnavailable ? 8_000 : 750,
                staleObservations: (provider) => {
                  const models = Array.from(availableById.get(provider.instanceId) ?? []);
                  return staleUsageObservations(provider, started, (window) =>
                    models.some((model) => usageWindowAppliesToModel(provider, window, model)),
                  );
                },
              })
              .pipe(Effect.flatMap((rows) => workspaceCatalogs(rows, true)));
        const kept: ServerProvider[] = [];
        const dropped: AutoRouteExclusion[] = [];
        for (const provider of providers) {
          if (local(provider)) {
            kept.push(provider);
            continue;
          }
          const paid = isPayPerUseAccount(provider);
          dropped.push({
            instanceId: provider.instanceId,
            model: null,
            reason: paid ? "metered" : "not_eligible",
            fundingSource: paid ? "snapshot" : "none",
          });
        }
        const candidates = kept.map(catalog);
        const proofs = new Map<ProviderInstanceId, Map<string, ServerProviderFunding>>();
        const verify = input.cachedOnly
          ? providerRegistry.observedWorkspaceFunding
          : providerRegistry.fundingForWorkspace;
        const cwd = input.cwd;
        const readAdmission = Effect.fn("AccountRouting.readAutoAdmission")(function* () {
          const now = yield* DateTime.now;
          return {
            nowMs: DateTime.toEpochMillis(now),
            recordedLimits: yield* projections.getUsageLimitedProviderInstances(
              now,
              runLiftsScope(providers),
            ),
          };
        });
        if (
          verify &&
          cwd &&
          candidates.some(({ provider }) => provider.auth.fundingScope === "workspace")
        ) {
          const initialAdmission = yield* readAdmission();
          const scoped = candidates.filter(
            ({ provider }) => provider.auth.fundingScope === "workspace",
          );
          const history =
            input.seats.length && ledger
              ? yield* ledger<{ driver: string; model: string }>`
            SELECT json_extract(r.payload_json, '$.autoRoute.driver') AS driver, json_extract(r.payload_json, '$.modelSelection.model') AS model
            FROM orchestration_v2_projection_runs r
            WHERE r.provider_instance_id IN ${ledger.in(scoped.map(({ provider }) => provider.instanceId))}
              AND r.requested_at >= ${DateTime.formatIso(DateTime.makeUnsafe(initialAdmission.nowMs - usageHistoryForRoutingMs))}
              AND r.status = 'completed' AND json_type(r.payload_json, '$.autoRoute.entitlement') = 'text'
              AND EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a JOIN orchestration_v2_projection_provider_turns p ON p.run_attempt_id = a.attempt_id
                WHERE a.run_id = r.run_id AND p.completed_at IS NOT NULL)
            GROUP BY 1, 2 HAVING count(*) >= 3
          `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.orElseSucceed(() => []),
                )
              : [];
          const previouslyUsed = Map.groupBy(history, (row) => row.driver);
          yield* Effect.forEach(
            candidates,
            ({ provider, groups, named, bySlug }) =>
              Effect.gen(function* () {
                if (provider.auth.fundingScope !== "workspace") return;
                const byModel = new Map<string, ServerProviderFunding>();
                proofs.set(provider.instanceId, byModel);
                const check = Effect.fn("AccountRouting.checkAutoModelFunding")(function* (
                  model: string,
                ) {
                  const cached = byModel.get(model);
                  if (cached) return cached;
                  const funding = yield* verify({ provider, model, cwd });
                  byModel.set(model, funding);
                  yield* Effect.annotateCurrentSpan({
                    "provider.instance_id": provider.instanceId,
                    "provider.model": autoDiagnosticModel(provider, model) ?? "",
                    "funding.verdict": funding,
                    "funding.source": input.cachedOnly ? "workspace_cache" : "workspace_probe",
                  });
                  return funding;
                });
                for (const model of named) yield* check(model);
                const previouslyPriced = new Set(
                  previouslyUsed.get(provider.driver)?.map((row) => row.model),
                );
                const peerMayShareAllowance = candidates.some(
                  (c) =>
                    c.provider.driver === provider.driver &&
                    c.provider.instanceId !== provider.instanceId,
                );
                for (const profiles of groups) {
                  const covered = new Map<string | null, string[][]>();
                  for (const [index, profile] of profiles.entries()) {
                    const slug = profile.model;
                    const tier = input.includeTierAlternatives
                      ? quotaAwareAutoModelTier(bySlug.get(slug)!)
                      : null;
                    const coveredPools = covered.get(tier) ?? [];
                    const pools = (provider.usageLimits?.windows ?? [])
                      .filter((w) => usageWindowAppliesToModel(provider, w, slug))
                      .map((w) => w.id);
                    if (
                      !peerMayShareAllowance &&
                      !previouslyPriced.has(slug) &&
                      coveredPools.some(
                        (seen) =>
                          seen.length === pools.length && seen.every((p, i) => p === pools[i]),
                      )
                    )
                      continue;

                    if (
                      index &&
                      provider.auth.status !== "authenticated" &&
                      !byModel.has(slug) &&
                      (bySlug.get(slug)?.funding ?? provider.auth.funding) !== "included"
                    ) {
                      // An unknown login's unclassified catalog may be entirely paid. An existing per-model proof still counts.
                      const cached = providerRegistry.observedWorkspaceFunding
                        ? yield* providerRegistry.observedWorkspaceFunding({
                            provider,
                            model: slug,
                            cwd,
                          })
                        : "unknown";
                      if (cached !== "included") continue;
                    }
                    if ((yield* check(slug)) !== "included") continue;
                    const admission = automaticAccountEligibility(provider, {
                      model: slug,
                      projectId: input.projectId,
                      settings,
                      ...initialAdmission,
                      workspaceFundingByModel: proofs,
                    });
                    if (admission.kind === "eligible" && !admission.onCredits) {
                      coveredPools.push(pools);
                      covered.set(tier, coveredPools);
                    }
                  }
                }
              }),
            { concurrency: 4, discard: true },
          );
        }
        const { nowMs, recordedLimits } = yield* readAdmission();
        const creditAccess = yield* readCreditAccess(
          settings,
          providers,
          input.requesterThreadId,
          input.cachedOnly && input.refreshWorkspaceInstanceId === undefined ? nowMs : undefined,
        );
        return {
          providers,
          settings,
          nowMs,
          projectId: input.projectId,
          selections: candidates.flatMap(({ base }) => (base ? [base] : [])),
          executableInstanceIds: new Set(candidates.map(({ provider }) => provider.instanceId)),
          workspaceFundingByModel: proofs,
          dropped,
          catalogEvidence: unverifiedCatalogs.size ? "unknown" : "known",
          creditAccess,
          recordedLimits,
          mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
            settings,
            providers,
            nowMs,
            mode: "loaded",
            automatic: true,
          }),
        };
      }),
      accountsWithRoom: Effect.fn("AccountRouting.accountsWithRoom")(
        function* (input) {
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          const cwd = input.cwd;
          const checkFunding = providerRegistry.fundingForWorkspace;
          const workspaceFunding = new Map<
            ProviderInstanceId,
            NonNullable<ServerProvider["auth"]["funding"]>
          >();
          if (input.funding === "verified" && cwd && checkFunding) {
            const scoped = providers.flatMap((provider) => {
              if (provider.driver !== input.driver || provider.auth.fundingScope !== "workspace")
                return [];
              const model = runnableModel(provider, { ...input, settings });
              return model === null ? [] : [{ provider, model }];
            });
            const readings = yield* Effect.forEach(
              scoped,
              ({ provider, model }) =>
                checkFunding({ provider, cwd, model }).pipe(
                  Effect.map((funding) => [provider.instanceId, funding] as const),
                ),
              { concurrency: 4 },
            );
            for (const [instanceId, funding] of readings) workspaceFunding.set(instanceId, funding);
          }
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
            settings,
            providers,
            nowMs: DateTime.toEpochMillis(now),
            mode: "discover",
            driver: input.driver,
          });
          return accountsWithRoom({
            ...input,
            workspaceFunding,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded,
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          }).map((account) => ({
            ...account,
            mcpSignInsNeeded: pendingSignIns({ mcpSignInsNeeded }, account.instanceId),
          }));
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.accounts-unavailable", {
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      ),
      limits: Effect.fn("AccountRouting.limits")(function* (request?: CreditRequest) {
        const now = yield* DateTime.now;
        const providers = yield* providerRegistry.getProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const creditAccess = yield* readCreditAccess(
          settings,
          providers,
          request?.requesterThreadId,
        );
        const input: LimitInput = {
          settings,
          recordedLimits: yield* readLimits(now, providers),
          nowMs: DateTime.toEpochMillis(now),
          creditAccess,
        };
        const limited = new Map<ProviderInstanceId, string | null>();
        const estimated = new Set<ProviderInstanceId>();
        const models = new Map<ProviderInstanceId, ReadonlySet<string>>();
        const credits = new Map<ProviderInstanceId, ProviderCreditUse>();
        const grants = new Map<ProviderInstanceId, ProviderCreditGrant>();
        for (const [instanceId, grant] of PrepaidCreditSpend.creditGrants(settings))
          grants.set(
            instanceId,
            PrepaidCreditSpend.creditGrantReport(grant, creditAccess.spent.get(instanceId)),
          );
        for (const provider of providers) {
          const use = creditUse(provider, input);
          if (use !== null) credits.set(provider.instanceId, use);
          const detail = accountLimitDetail(provider, input);
          if (detail !== null) {
            limited.set(provider.instanceId, limitEndIso(detail.end));
            if (detail.estimated) estimated.add(provider.instanceId);
          } else
            models.set(
              provider.instanceId,
              new Set(
                provider.models
                  .filter((model) => accountLimitEnd(provider, input, model.slug) !== null)
                  .map((model) => model.slug),
              ),
            );
        }
        return { accounts: limited, estimated, models, credits, grants };
      }),
      retryAccount: Effect.fn("AccountRouting.retryAccount")(function* (instanceId, request) {
        let providers = yield* providerRegistry.getProviders;
        let provider = providers.find((entry) => entry.instanceId === instanceId);
        if (provider === undefined) return yield* new UnknownAccountError({ instanceId });
        const before = yield* DateTime.now;
        const beforeMs = DateTime.toEpochMillis(before);
        const beforeSettings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const beforeInput: LimitInput = {
          settings: beforeSettings,
          recordedLimits: yield* readLimits(before, providers),
          nowMs: beforeMs,
          creditAccess: yield* readCreditAccess(
            beforeSettings,
            providers,
            request?.requesterThreadId,
          ),
        };
        const hold = accountUsageHold(provider, providers, beforeInput);
        const shouldCheckApiCredit =
          isPayPerUseAccount(provider) ||
          hold?.apiCredit === true ||
          (hold === null &&
            accountUsageTier(provider, beforeMs, null) === null &&
            provider.payPerUse !== undefined &&
            provider.payPerUse.enabled !== false &&
            provider.payPerUse.configurationError === undefined &&
            provider.payPerUse.balanceState === "exhausted");
        if (shouldCheckApiCredit) {
          if (Option.isNone(apiRecovery))
            return yield* new ApiCreditRecovery.ApiCreditRecoveryError({
              instanceId,
              detail: "API credit checks are unavailable on this server.",
            });
          yield* apiRecovery.value.check(instanceId);
          providers = yield* providerRegistry.getProviders;
          provider = providers.find((entry) => entry.instanceId === instanceId);
          if (provider === undefined) return yield* new UnknownAccountError({ instanceId });
        }
        yield* projections.liftUsageLimitHolds(instanceId, yield* DateTime.now).pipe(Effect.orDie);
        // Judged from the same reads as every launch, so the report cannot promise what they refuse.
        const now = yield* DateTime.now;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const admission = accountAdmission(provider, {
          settings,
          recordedLimits: yield* readLimits(now, providers),
          nowMs: DateTime.toEpochMillis(now),
          creditAccess: yield* readCreditAccess(settings, providers, request?.requesterThreadId),
        });
        return shouldCheckApiCredit ? { ...admission, apiCreditChecked: true as const } : admission;
      }),
      creditRefusal: Effect.fn("AccountRouting.creditRefusal")(function* (input) {
        const providers = yield* readCreditsFresh(input.instanceId, input.model);
        const provider = providers.find((entry) => entry.instanceId === input.instanceId);
        if (provider === undefined) return null;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (creditReadingIsStale(provider, input.model, nowMs))
          return { credits: "unverified" as const };
        return yield* judgeCredits({
          settings: yield* serverSettings.getSettings.pipe(Effect.orDie),
          providers,
          provider,
          threadId: input.threadId,
          model: input.model,
          nowMs,
        });
      }),
      creditAccess: Effect.fn("AccountRouting.creditAccess")(function* (requesterThreadId) {
        const providers = yield* providerRegistry.getProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        return yield* readCreditAccess(settings, providers, requesterThreadId);
      }),
      creditOverruns: Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const providers = yield* providerRegistry.getProviders;
        const onCredits = providers.filter(
          (provider) =>
            canSpendCodexPlanCredits(provider) &&
            codexCreditStanding(provider, nowMs) === "usable" &&
            exhaustedUsageWindow(provider, nowMs) !== undefined,
        );
        if (onCredits.length === 0) return [];
        const runs = yield* projections
          .getRunsUnderwayOn(onCredits.map((provider) => provider.instanceId))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.runs-underway-unavailable", {
                cause,
              }).pipe(Effect.as([])),
            ),
          );
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const overruns = yield* Effect.forEach(runs, (run) => {
          const provider = onCredits.find((entry) => entry.instanceId === run.providerInstanceId);
          if (provider === undefined) return Effect.succeed([]);
          return judgeCredits({
            settings,
            providers,
            provider,
            threadId: run.threadId,
            model: run.modelSelection.model,
            nowMs,
          }).pipe(Effect.map((refusal) => (refusal === null ? [] : [{ run, refusal }])));
        });
        return overruns.flat();
      }).pipe(Effect.withSpan("AccountRouting.creditOverruns")),
      // Unlike routing, a list the user reads fails loudly rather than showing no holds.
      holds: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const providers = yield* providerRegistry.getProviders;
        const recordedLimits = yield* projections
          .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
          .pipe(Effect.orDie);
        return usageHolds(providers, {
          settings: yield* serverSettings.getSettings.pipe(Effect.orDie),
          recordedLimits,
          nowMs: DateTime.toEpochMillis(now),
        });
      }).pipe(Effect.withSpan("AccountRouting.holds")),
      threadLimitStand: Effect.fn("AccountRouting.threadLimitStand")(
        function* (threadId) {
          const shell = yield* projections.getThreadShell(threadId);
          if (shell === null) return null;
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const settings = yield* serverSettings.getSettings;
          return threadLimitStand({
            selection: shell.modelSelection,
            ...(shell.autoRouteOwnerRunId === undefined ? {} : { autoRouted: true }),
            projectId: shell.projectId,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, threadId),
          });
        },
        // A notice must not break the chat it describes: with no reading, no limit is shown.
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.thread-limit-stand-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      launchLimit: Effect.fn("AccountRouting.launchLimit")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) return null;
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const limited = yield* readLimits(now, providers);
          const settings = yield* serverSettings.getSettings;
          const context = {
            ...input,
            settings,
            providers,
            recordedLimits: limited,
            nowMs: DateTime.toEpochMillis(now),
            mcpSignInsNeeded: new Map(),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const routed =
            input.allowFailover === true
              ? failoverLimitedLaunch(context).selection
              : input.selection;
          const selection =
            routed === input.selection ? routeNamedLaunch(context).selection : routed;
          const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
          return provider === undefined ? null : accountLimit(provider, context, selection.model);
        },
        (effect) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.launch-limit-failed", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      failoverLaunch: Effect.fn("AccountRouting.failoverLaunch")(
        function* (input) {
          const stay: LaunchRoute = { selection: input.selection, failover: null };
          if (input.selection.quotaAwareAuto === true) return stay;
          const settings = yield* serverSettings.getSettings;
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const named = input.selection;
          const namedAccount = providers.find(
            (provider) => provider.instanceId === named.instanceId,
          );
          if (namedAccount === undefined) return stay;
          const { driver } = namedAccount;
          const billingPriority = isPayPerUseAccount(namedAccount);
          const backgroundDisallowed =
            isBackgroundContext(input) &&
            !isProviderInstanceBackgroundAllowed(settings, named.instanceId);
          if (!settings.failoverLimitedThreads && !backgroundDisallowed && !billingPriority) {
            return stay;
          }
          const routingConstraints =
            input.queue?.auto && input.requesterThreadId !== undefined
              ? yield* projections.getAutoRoutingConstraints(
                  input.requesterThreadId,
                  input.queue.runId,
                )
              : input.routingConstraints;
          const context = {
            ...input,
            routingConstraints,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          if (input.discoverMcpSignIns === false) {
            const mcpSignInsNeeded = yield* readMcpSignIns(mcp, { ...context, mode: "loaded" });
            return failoverLimitedLaunch({ ...context, mcpSignInsNeeded });
          }
          const route = failoverLimitedLaunch({ ...context, mcpSignInsNeeded: new Map() });
          const crossProvider =
            route.failover?.reason === "usageLimit" &&
            route.failover.crossProviderFrom !== undefined;
          const destinationDriver = crossProvider
            ? (providers.find((provider) => provider.instanceId === route.selection.instanceId)
                ?.driver ?? driver)
            : driver;
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, {
            ...context,
            mode: "discover",
            driver: destinationDriver,
          });
          return failoverLimitedLaunch({ ...context, mcpSignInsNeeded });
        },
        // Without routing the launch still runs on its own account.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.launch-failed", { cause }).pipe(
                Effect.as({ selection: input.selection, failover: null } satisfies LaunchRoute),
              ),
            ),
          ),
      ),
      routeStartedAuto: Effect.fn("AccountRouting.routeStartedAuto")(
        function* (input) {
          const settings = yield* serverSettings.getSettings;
          const now = yield* DateTime.now;
          const providers = yield* providerRegistry.getProviders;
          const nowMs = DateTime.toEpochMillis(now);
          const context = {
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            nowMs,
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const mcpSignInsNeeded = yield* readMcpSignIns(mcp, { ...context, mode: "loaded" });
          const route = startedAutoRoute({ ...context, mcpSignInsNeeded });
          if (route.kind !== "reroute" || input.requesterThreadId === undefined) return route;
          const routingConstraints = yield* projections.getAutoRoutingConstraints(
            input.requesterThreadId,
          );
          return { ...route, ...(routingConstraints && { routingConstraints }) };
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.started-auto-failed", {
                cause,
              }).pipe(
                Effect.as({
                  kind: "stay",
                  selection: pinnedModelSelection(input.selection),
                } satisfies StartedAutoRoute),
              ),
            ),
          ),
      ),
      route: Effect.fn("AccountRouting.route")(
        function* (input) {
          if (input.selection.quotaAwareAuto === true) return input.selection;
          const providers = yield* providerRegistry.getProviders;
          const named = providers.find(
            (provider) => provider.instanceId === input.selection.instanceId,
          );
          if (
            named === undefined ||
            (!isPayPerUseAccount(named) && input.scheduledContinuation === undefined)
          )
            return input.selection;
          const now = yield* DateTime.now;
          const settings = yield* serverSettings.getSettings;
          // A message dispatch must not wait on or start a provider, so only what is loaded counts.
          const context = {
            ...input,
            settings,
            providers,
            recordedLimits: yield* readLimits(now, providers),
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings,
              providers,
              nowMs: DateTime.toEpochMillis(now),
              mode: "loaded",
            }),
            nowMs: DateTime.toEpochMillis(now),
            creditAccess: yield* readCreditAccess(settings, providers, input.requesterThreadId),
          };
          const selection = routeAccount(context);
          return input.scheduledContinuation === undefined
            ? selection
            : (scheduledContinuationTarget({
                ...context,
                ...input.scheduledContinuation,
                selection,
              }) ?? selection);
        },
        // Routing only improves where a turn starts; the selected account still runs without it.
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-routing.failed", { cause }).pipe(
                Effect.as(input.selection),
              ),
            ),
          ),
      ),
    };
  }),
);
