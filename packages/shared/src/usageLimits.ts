import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  isReasoningEffortOption,
  PROVIDER_DISPLAY_NAMES,
  REASONING_EFFORT_OPTION_IDS,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable } from "@t3tools/contracts/provider";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { usageLoginIdentity } from "@t3tools/contracts/providerUsageLimits";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageScope,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import {
  isProviderInstanceBackgroundAllowed,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import * as DateTime from "effect/DateTime";

import {
  canAccountRun,
  isAccountReady,
  orderProviderInstancesForFailover,
  resolveFallbackProviderDriver,
  supportsAccountFailover,
} from "./serverSettings.ts";
import { msg, t, tn } from "./i18n.ts";
import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";
import {
  acceptedOptionSelections,
  antigravityModelFamily,
  resolveSelectableModel,
  withModelSelectionOptions,
} from "./model.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Claude's model families; a `seven_day_<family>` window or refusal holds only that family. */
export const CLAUDE_MODEL_FAMILIES: ReadonlyArray<string> = ["opus", "sonnet", "haiku", "fable"];

/** The model scope a Claude `seven_day_<scope>` window limits, such as `opus`; undefined when it limits the account. */
export function claudeUsageWindowScope(windowId: string): string | undefined {
  return windowId.match(/^seven_day_(.+)$/)?.[1];
}

/** Whether a usage scope such as `opus` covers `model`: every scope word is a word of the slug. */
export function usageScopeCoversModel(scope: string, model: string | null | undefined): boolean {
  const words = model?.toLowerCase().split(/[^a-z0-9]+/) ?? [];
  return scope.split("_").every((word) => words.includes(word));
}

// Claude and ChatGPT subscriptions use a five-hour session window. The server's hold-end index
// (migration 080) bounds refusal reads by it; a longer hold needs a new index.
const DEFAULT_USAGE_HOLD_MINS = 5 * 60;

/** How long a limit with no known end holds: the account's shortest usage window, at most five hours. */
export function usageHoldMs(limits: ServerProviderUsageLimits | undefined): number {
  const durations = (limits?.windows ?? []).flatMap((window) =>
    window.windowDurationMins != null && window.windowDurationMins > 0
      ? [window.windowDurationMins]
      : [],
  );
  return Math.min(DEFAULT_USAGE_HOLD_MINS, ...durations) * MINUTE;
}

/** When a used-up window stops limiting: its reset, else the hold from when it was first seen used up. */
export function usageWindowLimitEnd(
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
): number {
  // A sparse update can advance the aggregate check without observing this window.
  return (
    resetMillis(window) ??
    Date.parse(
      window.exhaustedSince ?? window.observedAt ?? limits.accountReadAt ?? limits.checkedAt,
    ) + usageHoldMs(limits)
  );
}

const refreshAfterMs = 10 * MINUTE;

/** Preserve the provider timestamp for receipts. A slightly fast provider clock adds no age. */
export function usageObservationAge(at: string | undefined, nowMs: number): number | null {
  const age = nowMs - Date.parse(at ?? "");
  return Number.isFinite(age) && age >= -2 * MINUTE ? Math.max(0, age) : null;
}

export function usageObservationFresh(at: string | undefined, nowMs: number): boolean {
  const age = usageObservationAge(at, nowMs);
  return age !== null && age <= refreshAfterMs;
}

const defaultDurationMs = {
  session: DEFAULT_USAGE_HOLD_MINS * MINUTE,
  weekly: 7 * DAY,
  monthly: 30 * DAY,
  other: null,
};

/** Estimate room for routing only. Neither a reset nor permission to run can be inferred from it. */
export function remainingUsagePercent(
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
  observedAt: string | undefined,
  nowMs: number,
): number | null {
  const age = usageObservationAge(observedAt, nowMs);
  if (
    age === null ||
    limits.unavailable?.reason === "unsupported" ||
    usageWindowLimitEnd(limits, window) <= nowMs
  )
    return null;
  if (window.usedPercent >= 100) {
    const since = Date.parse(window.exhaustedSince ?? observedAt ?? "");
    if (
      limits.usageAllowed === true &&
      since <= Date.parse(limits.accountReadAt ?? limits.checkedAt)
    )
      return null;
    return 0;
  }
  const duration =
    window.windowDurationMins && window.windowDurationMins > 0
      ? window.windowDurationMins * MINUTE
      : defaultDurationMs[window.kind];
  const remaining = 100 - window.usedPercent;
  if (duration === null) return age <= refreshAfterMs ? remaining : null;
  if (age >= duration) return null;
  const trust = Math.max(refreshAfterMs, Math.min(HOUR, duration / 10));
  // Without a measured rate, budget one allowance per period beyond the trust horizon.
  return Math.max(0, remaining - (100 * Math.max(0, age - trust)) / duration);
}

export function usageWindowScope(
  driver: ServerProvider["driver"],
  window: ServerProviderUsageWindow,
): ServerProviderUsageScope {
  if (window.scope !== undefined) return window.scope;
  if (
    window.model !== undefined ||
    window.modelIds !== undefined ||
    window.providerIds !== undefined
  )
    return "model";
  switch (driver) {
    case "claudeAgent":
      if (window.id === "monthly_spend") return "spending-cap";
      return claudeUsageWindowScope(window.id) === undefined ? "account" : "model";
    case "antigravity":
      // An untagged gemini-weekly could be an aggregate from the legacy models endpoint.
      if (window.id === "gemini-5h") return "gemini-default";
      if (window.id.startsWith("gemini-argon-")) return "gemini-argon";
      if (window.id.startsWith("gemini-carbon-")) return "gemini-carbon";
      if (window.id.startsWith("3p-")) return "third-party";
      return "unknown";
    case "codex":
      return window.id === CODEX_CREDIT_LIMIT_WINDOW_ID ? "spending-cap" : "account";
    case "opencode":
      return window.id.startsWith("go_") ? "opencode-go" : "account";
    case "cursor":
      if (window.id === "autoPercentUsed") return "cursor-auto";
      if (window.id === "apiPercentUsed") return "cursor-api";
      return window.id === "totalPercentUsed" ? "unknown" : "account";
    default:
      return "account";
  }
}

const usesCursorAutoPool = (model: string) => /^(auto|default|grok|composer)/.test(model);

function antigravityQuotaFamily(models: ServerProvider["models"], model: string): string {
  const canonical = antigravityModelFamily(model);
  if (canonical !== undefined) return canonical;
  const entry = models.find((entry) =>
    model === ANTIGRAVITY_DEFAULT_MODEL ? entry.isDefault : entry.slug === model,
  );
  return entry && !entry.isCustom
    ? (antigravityModelFamily(entry.slug) ?? entry.nativeModelFamily ?? model)
    : model;
}

const ANTIGRAVITY_QUOTA_METERS = [
  "gemini-default",
  "gemini-argon",
  "gemini-carbon",
  "third-party",
] as const;
export type AntigravityQuotaMeter = (typeof ANTIGRAVITY_QUOTA_METERS)[number];

/** The Antigravity quota `model` draws on; undefined for a model of no known family. */
export function antigravityQuotaMeter(
  models: ServerProvider["models"],
  model: string,
): AntigravityQuotaMeter | undefined {
  const family = antigravityQuotaFamily(models, model);
  if (family === ANTIGRAVITY_DEFAULT_MODEL) return "gemini-default";
  if (/^(claude|gpt)(?:-|$)/.test(family)) return "third-party";
  if (!/^gemini(?:-|$)/.test(family)) return undefined;
  if (usageScopeCoversModel("argon", family)) return "gemini-argon";
  if (usageScopeCoversModel("carbon", family)) return "gemini-carbon";
  return "gemini-default";
}

const isAntigravityQuotaMeter = (scope: string): scope is AntigravityQuotaMeter =>
  (ANTIGRAVITY_QUOTA_METERS as ReadonlyArray<string>).includes(scope);

// ACP can report a single Gemini allowance even when the catalog lists Argon and Carbon.
function reportedQuotaMeter(
  provider: Pick<ServerProvider, "driver" | "usageLimits">,
  meter: AntigravityQuotaMeter | undefined,
) {
  const limits = provider.usageLimits;
  if (
    (meter !== "gemini-argon" && meter !== "gemini-carbon") ||
    limits?.source !== "antigravity-acp" ||
    limits.unavailable !== undefined
  )
    return meter;
  let shared = false;
  for (const window of limits.windows) {
    const scope = usageWindowScope(provider.driver, window);
    if (scope === meter) return meter;
    if (scope === "gemini-default") shared = true;
  }
  return shared ? "gemini-default" : meter;
}

/**
 * Whether a usage-limit refusal scoped to `scope` holds `model`, or work on `model` lifts it. An
 * Antigravity refusal names its quota meter, which a model's words cannot show.
 */
export function refusalScopeCoversModel(
  provider: Pick<ServerProvider, "driver" | "models" | "usageLimits"> | undefined,
  scope: string,
  model: string | null | undefined,
): boolean {
  if (provider?.driver === "antigravity" && isAntigravityQuotaMeter(scope)) {
    return (
      model != null &&
      reportedQuotaMeter(provider, antigravityQuotaMeter(provider.models, model)) ===
        reportedQuotaMeter(provider, scope)
    );
  }
  return usageScopeCoversModel(scope, model);
}

/**
 * How long a meter refusal holds even when a reading shows room: Antigravity can refuse under 100%,
 * so a wrong release costs at most one refused turn an hour per meter, as a usage-probe lift does.
 */
export const METER_REFUSAL_MIN_HOLD_MS = 60 * 60_000;

/**
 * Whether a reading after a refusal scoped to `scope` shows that meter has room again: every window
 * of the meter was read at least `METER_REFUSAL_MIN_HOLD_MS` after `refusedAt` and is under 100%.
 * Only Antigravity's quota meters are scopes of windows of their own; a model family such as
 * Claude's `opus` is not.
 */
export function meterReadingShowsRoom(
  provider: Pick<ServerProvider, "driver" | "usageLimits">,
  scope: string,
  refusedAt: string,
): boolean {
  if (!isAntigravityQuotaMeter(scope) || provider.usageLimits?.unavailable !== undefined)
    return false;
  const readAfterMs = Date.parse(refusedAt) + METER_REFUSAL_MIN_HOLD_MS;
  const reported = reportedQuotaMeter(provider, scope);
  const meter = (provider.usageLimits?.windows ?? []).filter(
    (window) => usageWindowScope(provider.driver, window) === reported,
  );
  return (
    meter.length > 0 &&
    meter.every(
      (window) => window.usedPercent < 100 && Date.parse(window.observedAt ?? "") >= readAfterMs,
    )
  );
}

/** Whether a rate window covers a canonical model slug. Pass null for account-wide windows. */
export function usageWindowAppliesToModel(
  provider: Pick<ServerProvider, "driver" | "models" | "usageLimits">,
  window: ServerProviderUsageWindow,
  model: string | null,
): boolean {
  const scope = usageWindowScope(provider.driver, window);
  if (window.modelIds !== undefined && (model === null || !window.modelIds.includes(model)))
    return false;
  if (
    window.providerIds !== undefined &&
    (model === null || !window.providerIds.includes(model.split("/")[0] ?? ""))
  )
    return false;
  if (scope === "account") return true;
  if (model === null) return false;
  if (typeof scope === "object") return scope.models.includes(model);
  switch (scope) {
    case "model": {
      const family =
        provider.driver === "claudeAgent" ? claudeUsageWindowScope(window.id) : undefined;
      if (family !== undefined) return usageScopeCoversModel(family, model);
      return window.model === undefined
        ? window.modelIds !== undefined || window.providerIds !== undefined
        : window.model === model;
    }
    case "gemini-default":
    case "gemini-argon":
    case "gemini-carbon":
    case "third-party":
      return reportedQuotaMeter(provider, antigravityQuotaMeter(provider.models, model)) === scope;
    case "opencode-go":
      return model.startsWith("opencode-go/");
    case "cursor-auto":
      return usesCursorAutoPool(model);
    case "cursor-api":
      return true;
    case "spending-cap":
    case "unknown":
      return false;
  }
}

/**
 * When the first weekly window that limits `model` on this account resets, after `now`; null
 * when no reading gives one. What is left of an allowance that resets sooner is lost sooner.
 */
export function nextWeeklyResetMs(
  provider: ServerProvider,
  now: number,
  model: string,
): number | null {
  const resets = (provider.usageLimits?.windows ?? []).flatMap((window) => {
    const reset = resetMillis(window);
    return window.kind === "weekly" &&
      reset !== null &&
      reset > now &&
      usageWindowAppliesToModel(provider, window, model)
      ? [reset]
      : [];
  });
  return resets.length === 0 ? null : Math.min(...resets);
}

function usedUpWindows(provider: ServerProvider | undefined, now: number) {
  const limits = provider?.usageLimits;
  if (provider === undefined || limits === undefined) return null;
  const end = (window: ServerProviderUsageWindow) => usageWindowLimitEnd(limits, window);
  const live = limits.windows.filter((window) => {
    const scope = usageWindowScope(provider.driver, window);
    return scope !== "spending-cap" && scope !== "unknown" && end(window) > now;
  });
  const usedUp = live.filter((window) => window.usedPercent >= 100);
  const accountWide = (window: ServerProviderUsageWindow) =>
    usageWindowAppliesToModel(provider, window, null);
  if (limits.usageAllowed === true) {
    // A provider's yes covers exhaustion already observed, including bars left at 100% after a reset.
    const allowedAt = Date.parse(limits.accountReadAt ?? limits.checkedAt);
    return {
      end,
      windows: usedUp.filter(
        (window) =>
          !accountWide(window) &&
          Date.parse(window.exhaustedSince ?? window.observedAt ?? "") > allowedAt,
      ),
    };
  }
  if (limits.usageAllowed !== false || usedUp.some(accountWide)) return { end, windows: usedUp };
  // Its no outranks them too: the fullest account-wide windows hold the account until they reset.
  const held = live.filter(accountWide);
  const fullest = Math.max(...held.map((window) => window.usedPercent));
  return { end, windows: [...usedUp, ...held.filter((window) => window.usedPercent === fullest)] };
}

function latestEnding(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  end: (window: ServerProviderUsageWindow) => number,
) {
  return windows.reduce<ServerProviderUsageWindow | undefined>(
    (latest, window) => (latest === undefined || end(window) > end(latest) ? window : latest),
    undefined,
  );
}

/**
 * The used-up window that holds `model` longest, so its end is when the model has room again.
 * Omit the model to inspect any pool; null asks only for an account-wide limit.
 */
export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
) {
  const used = usedUpWindows(provider, now);
  if (provider === undefined || used === null) return undefined;
  const { end } = used;
  const windows = used.windows;
  if (model === undefined) return latestEnding(windows, end);
  if (provider.driver === "cursor") {
    const api = windows.find((window) => window.id === "apiPercentUsed");
    // Auto and Cursor's own models fall back to the other pool, so the first one back frees them.
    const auto = windows.find((window) => window.id === "autoPercentUsed");
    const pooled =
      model !== null && !usesCursorAutoPool(model)
        ? api
        : auto && api && (end(auto) < end(api) ? auto : api);
    return latestEnding(
      windows.filter((window) =>
        window === auto || window === api
          ? window === pooled
          : usageWindowAppliesToModel(provider, window, model),
      ),
      end,
    );
  }
  return latestEnding(
    windows.filter((window) => usageWindowAppliesToModel(provider, window, model)),
    end,
  );
}

/** Default soft-drain threshold (%) for non-weekly / short session windows (e.g. 5-hour). */
export const DEFAULT_SOFT_DRAIN_5H_PERCENT = 88;
/** Default soft-drain threshold (%) for weekly quota windows. */
export const DEFAULT_SOFT_DRAIN_WEEKLY_PERCENT = 92;

/** Headroom penalty applied per active concurrent run on an account to avoid dogpiling. */
const ACTIVE_RUN_HEADROOM_PENALTY = 6;

function liveRateWindows(provider: ServerProvider, now: number) {
  const limits = provider.usageLimits;
  if (limits === undefined) return null;
  const end = (window: ServerProviderUsageWindow) => usageWindowLimitEnd(limits, window);
  const live = limits.windows.filter((window) => {
    const scope = usageWindowScope(provider.driver, window);
    return scope !== "spending-cap" && scope !== "unknown" && end(window) > now;
  });
  const room = (window: ServerProviderUsageWindow) =>
    remainingUsagePercent(
      limits,
      window,
      window.observedAt ??
        (limits.streamOnly || limits.unavailable
          ? undefined
          : (limits.accountReadAt ?? limits.checkedAt)),
      now,
    );
  return { limits, live, end, room };
}

/** A future reset alone does not make a reading usable for ranking. */
export function hasLiveUsageWindows(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
): boolean {
  if (provider === undefined) return false;
  const rated = liveRateWindows(provider, now);
  if (rated === null) return false;
  return rated.live.some(
    (window) =>
      (model === undefined || usageWindowAppliesToModel(provider, window, model)) &&
      rated.room(window) !== null,
  );
}

/**
 * First live, applicable usage window at or above the soft-drain threshold (88% session / 92% weekly).
 * Returns `undefined` while `usageAllowed === true` with no newer reading.
 */
export function softDrainingUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
  thresholds?: {
    readonly sessionPercent?: number;
    readonly weeklyPercent?: number;
  },
): ServerProviderUsageWindow | undefined {
  if (provider === undefined) return undefined;
  const rated = liveRateWindows(provider, now);
  if (rated === null) return undefined;
  const { limits, live, end } = rated;
  const sessionPercent = thresholds?.sessionPercent ?? DEFAULT_SOFT_DRAIN_5H_PERCENT;
  const weeklyPercent = thresholds?.weeklyPercent ?? DEFAULT_SOFT_DRAIN_WEEKLY_PERCENT;
  const exceedsThreshold = (window: ServerProviderUsageWindow) =>
    window.usedPercent >= (window.kind === "weekly" ? weeklyPercent : sessionPercent);
  const accountWide = (window: ServerProviderUsageWindow) =>
    usageWindowAppliesToModel(provider, window, null);
  const overThreshold = live.filter(exceedsThreshold);
  let windows: ReadonlyArray<ServerProviderUsageWindow>;
  if (limits.usageAllowed === true) {
    const allowedAt = Date.parse(limits.accountReadAt ?? limits.checkedAt);
    windows = overThreshold.filter(
      (window) => Date.parse(window.exhaustedSince ?? window.observedAt ?? "") > allowedAt,
    );
  } else if (limits.usageAllowed === false && !overThreshold.some(accountWide)) {
    const held = live.filter(accountWide);
    const fullest = Math.max(...held.map((window) => window.usedPercent));
    windows = [...overThreshold, ...held.filter((window) => window.usedPercent === fullest)];
  } else {
    windows = overThreshold;
  }
  if (model === undefined) return latestEnding(windows, end);
  if (provider.driver === "cursor") {
    const api = windows.find((window) => window.id === "apiPercentUsed");
    const auto = windows.find((window) => window.id === "autoPercentUsed");
    const pooled =
      model !== null && !usesCursorAutoPool(model)
        ? api
        : auto && api && (end(auto) < end(api) ? auto : api);
    return latestEnding(
      windows.filter((window) =>
        window === auto || window === api
          ? window === pooled
          : usageWindowAppliesToModel(provider, window, model),
      ),
      end,
    );
  }
  return latestEnding(
    windows.filter((window) => usageWindowAppliesToModel(provider, window, model)),
    end,
  );
}

/**
 * Remaining quota headroom (`0..100`) across all live applicable usage windows for `model`.
 * Returns `100` without applicable observations. A provider denial or a live exhausted window
 * gives zero unless a later allowance superseded that bar.
 */
export function accountHeadroomPercent(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
): number {
  if (provider === undefined) return 100;
  const rated = liveRateWindows(provider, now);
  if (rated === null) return 100;
  const { limits, live } = rated;
  const applicable =
    model === undefined
      ? live
      : live.filter((window) => usageWindowAppliesToModel(provider, window, model));
  if (applicable.length === 0) return 100;
  const accountWide = (window: ServerProviderUsageWindow) =>
    usageWindowAppliesToModel(provider, window, null);
  if (limits.usageAllowed === false && live.some(accountWide)) return 0;
  const pooled =
    provider.driver === "cursor" &&
    model !== undefined &&
    (model === null || usesCursorAutoPool(model));
  let minimum = 100;
  let poolRoom: number | undefined;
  for (const window of applicable) {
    const room = rated.room(window);
    if (room === null) continue;
    if (pooled && (window.id === "autoPercentUsed" || window.id === "apiPercentUsed"))
      poolRoom = Math.max(poolRoom ?? 0, room);
    else minimum = Math.min(minimum, room);
  }
  return Math.min(minimum, poolRoom ?? 100);
}

/**
 * Ranks non-soft-draining accounts first, then highest effective headroom
 * (`accountHeadroomPercent - activeRuns * 6`), breaking ties by soonest weekly reset.
 */
export function compareAccountsByHeadroom(
  a: { readonly provider: ServerProvider; readonly activeRuns?: number; readonly model: string },
  b: { readonly provider: ServerProvider; readonly activeRuns?: number; readonly model: string },
  now: number,
): number {
  const aDraining = softDrainingUsageWindow(a.provider, now, a.model) !== undefined;
  const bDraining = softDrainingUsageWindow(b.provider, now, b.model) !== undefined;
  if (aDraining !== bDraining) return aDraining ? 1 : -1;
  const aEffectiveHeadroom =
    accountHeadroomPercent(a.provider, now, a.model) -
    Math.max(0, a.activeRuns ?? 0) * ACTIVE_RUN_HEADROOM_PENALTY;
  const bEffectiveHeadroom =
    accountHeadroomPercent(b.provider, now, b.model) -
    Math.max(0, b.activeRuns ?? 0) * ACTIVE_RUN_HEADROOM_PENALTY;
  if (aEffectiveHeadroom !== bEffectiveHeadroom) return bEffectiveHeadroom - aEffectiveHeadroom;
  const aReset = nextWeeklyResetMs(a.provider, now, a.model) ?? Infinity;
  const bReset = nextWeeklyResetMs(b.provider, now, b.model) ?? Infinity;
  if (aReset === bReset) return 0;
  return aReset - bReset;
}

/** Codex's spend control: the most of its prepaid credits a workspace member may spend each month. */
const CODEX_CREDIT_LIMIT_WINDOW_ID = "individual";

/**
 * Whether this Codex account's prepaid credits could pay for work past its plan: "used_up" when
 * the balance or the monthly credit limit is spent, null for other providers and accounts without
 * credits. A balance the reading leaves out or cannot be read as a number counts as usable.
 */
export function codexCreditStanding(
  provider: ServerProvider,
  now: number,
): "usable" | "used_up" | null {
  const limits = provider.usageLimits;
  if (provider.driver !== "codex" || limits?.credits === undefined) return null;
  const creditLimit = limits.windows.find((window) => window.id === CODEX_CREDIT_LIMIT_WINDOW_ID);
  if (
    creditLimit !== undefined &&
    creditLimit.usedPercent >= 100 &&
    usageWindowLimitEnd(limits, creditLimit) > now
  )
    return "used_up";
  if (limits.credits.unlimited || limits.credits.balance === undefined) return "usable";
  const balance = Number(limits.credits.balance);
  return Number.isFinite(balance) && balance <= 0 ? "used_up" : "usable";
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly background?: boolean | undefined;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || selection.quotaAwareAuto || !input.fallbackSelection)
    return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window =
    provider && hasUsableApiCredit(provider, input.now)
      ? undefined
      : exhaustedUsageWindow(provider, input.now, selection.model);
  const disallowedForBackground =
    input.background === true &&
    input.settings !== undefined &&
    !isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId);
  const apiSpent =
    provider !== undefined &&
    isPayPerUseAccount(provider) &&
    accountUsageTier(provider, input.now, selection.model) === null;
  const usable = (entry: ServerProvider | undefined, model: string): entry is ServerProvider =>
    entry !== undefined &&
    (input.settings
      ? canAccountRun(entry, input.settings, input.projectId ?? null, {
          background: input.background,
        })
      : isAccountReady(entry)) &&
    (entry.driver === "claudeAgent"
      ? accountUsageTier(entry, input.now, model) !== null
      : !exhaustedUsageWindow(entry, input.now, model));
  // As account switching does, an account takes the thread only when it lists the model and is not pay-per-use.
  const anyAccountUsable = (driver: ServerProvider["driver"], model: string) =>
    input.providers.some((entry) => {
      if (isPayPerUseAccount(entry)) return false;
      const listed =
        entry.driver === driver ? resolveSelectableModel(driver, model, entry.models) : null;
      return listed !== null && usable(entry, listed);
    });
  if (
    !provider ||
    (!window && !apiSpent && !disallowedForBackground) ||
    (!disallowedForBackground &&
      // A named API account moves to plan capacity even with account switching off.
      (input.settings?.failoverLimitedThreads === true || isPayPerUseAccount(provider)) &&
      anyAccountUsable(provider.driver, selection.model))
  )
    return unchanged;
  const fallbackReason = { provider, resetsAt: window?.resetsAt ?? null };
  if (input.fallbackSelection.quotaAwareAuto) {
    return { selection: input.fallbackSelection, fallback: fallbackReason };
  }
  const fallbackSelection = input.fallbackSelection;
  const adaptFallback = (
    candidate: ServerProvider,
    resolvedModel: string,
    base: ModelSelection,
  ) => {
    const descriptors = candidate.models.find((entry) => entry.slug === resolvedModel)?.capabilities
      ?.optionDescriptors;
    const adapted = withModelSelectionOptions(
      base,
      acceptedOptionSelections(descriptors, fallbackSelection.options),
    );
    return {
      selection: withEffortOf(adapted, descriptors, selection, provider),
      fallback: fallbackReason,
    };
  };
  const namedFallback = input.providers.find(
    (entry) => entry.instanceId === fallbackSelection.instanceId,
  );
  if (namedFallback && usable(namedFallback, fallbackSelection.model)) {
    const resolvedModel =
      resolveSelectableModel(namedFallback.driver, fallbackSelection.model, namedFallback.models) ??
      fallbackSelection.model;
    return adaptFallback(namedFallback, resolvedModel, fallbackSelection);
  }
  const fallbackDriver = resolveFallbackProviderDriver({
    instanceId: fallbackSelection.instanceId,
    providers: input.providers,
    providerInstances: input.settings?.providerInstances,
  });
  if (fallbackDriver === undefined) return unchanged;
  const peers = input.providers.filter(
    (entry) =>
      entry.driver === fallbackDriver &&
      entry.instanceId !== fallbackSelection.instanceId &&
      entry.instanceId !== provider.instanceId &&
      !isPayPerUseAccount(entry),
  );
  const orderedPeers = input.settings
    ? orderProviderInstancesForFailover(input.settings.providerInstanceFailoverOrder, peers)
    : peers;
  for (const candidate of orderedPeers) {
    const model = resolveSelectableModel(
      candidate.driver,
      fallbackSelection.model,
      candidate.models,
    );
    if (model === null || !usable(candidate, model)) continue;
    return adaptFallback(candidate, model, {
      ...fallbackSelection,
      instanceId: candidate.instanceId,
      model,
    });
  }
  return unchanged;
}

/** The fallback keeps the default's effort level when its own model offers that level. */
function withEffortOf(
  target: ModelSelection,
  targetDescriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  source: ModelSelection,
  sourceProvider: ServerProvider,
): ModelSelection {
  const descriptor = targetDescriptors?.find(isReasoningEffortOption);
  if (descriptor === undefined || target.options?.some((option) => option.id === descriptor.id)) {
    return target;
  }
  const sourceModel =
    resolveSelectableModel(sourceProvider.driver, source.model, sourceProvider.models) ??
    source.model;
  const sourceDescriptors = sourceProvider.models.find((entry) => entry.slug === sourceModel)
    ?.capabilities?.optionDescriptors;
  const sourceEffortId = sourceDescriptors?.find(isReasoningEffortOption)?.id;
  // A saved selection carries no role: its model names the effort option, and a listed id from an
  // older save still counts unless the model now uses that id for something else.
  const effort = (
    source.options?.find((option) => option.id === sourceEffortId) ??
    source.options?.find(
      (option) =>
        REASONING_EFFORT_OPTION_IDS.includes(option.id) &&
        !sourceDescriptors?.some((entry) => entry.id === option.id),
    )
  )?.value;
  return typeof effort === "string" && descriptor.options.some((choice) => choice.id === effort)
    ? { ...target, options: [...(target.options ?? []), { id: descriptor.id, value: effort }] }
    : target;
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/**
 * ChatGPT's own limit on a connected app's sign-in: the plan still has room, and no setting in
 * ChatGPT lifts it. CodeShip records it when a sharing stop arrives with no exhausted window.
 */
export const CHATGPT_APP_CAP_CODE = "chatgpt_app_cap";
/**
 * Short cooldown after an OAuth token-refresh failure during session open (timeout or exchange
 * error) so consecutive launches fail over instead of repeating the outage without signing out.
 */
export const AUTH_REFRESH_FAILURE_COOLDOWN_MS = 5 * 60_000;
export const isChatGptUsageLimitCode = (code: string | null | undefined) =>
  code === CHATGPT_USAGE_LIMIT_CODE || code === CHATGPT_APP_CAP_CODE;
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T3.CodeShip. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: msg("Overall"),
    description: msg("All usage on your plan this billing cycle."),
  },
  {
    id: "autoPercentUsed",
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  {
    id: "apiPercentUsed",
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: typeof t = t) {
  const window = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  const details = window && {
    id: window.id,
    label: resolve(window.label),
    description: resolve(window.description),
  };
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function providersWithLimits(providers: readonly ServerProvider[]): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    /** Without one, the environment counts as connected. */
    readonly connection?: { readonly phase: string } | undefined;
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

/** A connected environment can re-read its limits; any other keeps showing its last reading. */
function isConnected(presentation: {
  readonly connection?: { readonly phase: string } | undefined;
}) {
  return presentation.connection === undefined || presentation.connection.phase === "connected";
}

/** A connected environment where the account can sign in to have its limits read there. */
export interface LimitsSignInTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
}

export interface ExternalUsageAccount {
  readonly key: string;
  readonly names: readonly string[];
  readonly email: string | undefined;
  readonly environments: readonly string[];
  readonly signIns: readonly LimitsSignInTarget[];
}

export interface ExternalUsageLink {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly url: string;
  readonly message: string | undefined;
  readonly accounts: readonly ExternalUsageAccount[];
}

/** Accounts some environment or hub reads limits for, even where another sign-in of theirs cannot. */
function loginsWithLimits(presentations: LimitPresentations): ReadonlySet<string> {
  const logins = new Set<string>();
  for (const presentation of presentations.values()) {
    const reports = [
      ...providersWithLimits(presentation.serverConfig?.providers ?? []).map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ];
    for (const report of reports) {
      const login = emailKey(report.driver, report.email);
      if (login && report.usageLimits && limitsNotice(report.usageLimits) === null) {
        logins.add(login);
      }
    }
  }
  return logins;
}

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
): readonly ExternalUsageLink[] {
  const readable = loginsWithLimits(presentations);
  const links = new Map<
    string,
    {
      readonly link: Omit<ExternalUsageLink, "accounts">;
      readonly accounts: Map<string, ExternalUsageAccount>;
    }
  >();
  for (const [environmentId, presentation] of presentations) {
    const environment = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (!external || provider.auth.status !== "authenticated") continue;
      const login = emailKey(provider.driver, provider.auth.email);
      const canSignIn = provider.usageLimits?.limitsSignIn === true && isConnected(presentation);
      // Its limits already show in a bar, and this environment cannot read them itself.
      if (login && readable.has(login) && !canSignIn) continue;
      const linkKey = `${provider.driver}:${external.url}`;
      const entry = links.get(linkKey) ?? {
        link: {
          ...external,
          driver: provider.driver,
          message: provider.usageLimits?.unavailable?.message,
        },
        accounts: new Map(),
      };
      links.set(linkKey, entry);
      const key = login
        ? `${login}${provider.auth.workspaceId ? `:${provider.auth.workspaceId}` : ""}`
        : `${environmentId}:${provider.instanceId}`;
      const previous = entry.accounts.get(key);
      entry.accounts.set(key, {
        key,
        names: [
          ...new Set([
            ...(previous?.names ?? []),
            provider.displayName?.trim() || String(provider.instanceId),
          ]),
        ],
        email: previous?.email ?? provider.auth.email,
        environments: [...new Set([...(previous?.environments ?? []), environment])],
        signIns: [
          ...(previous?.signIns ?? []),
          ...(canSignIn
            ? [{ environmentId, environmentLabel: environment, instanceId: provider.instanceId }]
            : []),
        ],
      });
    }
  }
  return [...links.values()].map(({ link, accounts }) => ({
    ...link,
    accounts: [...accounts.values()].sort((left, right) =>
      left.names[0]!.localeCompare(right.names[0]!),
    ),
  }));
}

function emailKey(driver: ServerProvider["driver"], email: string | undefined): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  return normalizedEmail ? `${driver}:${normalizedEmail}` : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly profileId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  profileId: provider.auth.profileId,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

interface AccountIdentity {
  readonly login: string | null;
  readonly profile: string | null;
  readonly subscription: string | null;
  readonly workspace: string | undefined;
}

function accountIdentity(report: AccountReport): AccountIdentity {
  const { accountKey, profileId } = usageLoginIdentity(
    report.driver,
    report.usageLimits,
    report.profileId,
  );
  const profile = profileId ? `${report.driver}:profile:${profileId}` : null;
  const fingerprint = report.usageLimits?.credentialFingerprint;
  return {
    login:
      emailKey(report.driver, report.email) ??
      (!profile && fingerprint ? `${report.driver}:credential:${fingerprint}` : null),
    profile,
    subscription: accountKey ? `${report.driver}:account:${accountKey}` : null,
    workspace: report.workspaceId,
  };
}

export interface LimitAccountWorkspaces {
  readonly resolveKey: ReturnType<typeof accountKeyResolver>;
  readonly byHub: ReadonlyMap<string, readonly AccountIdentity[]>;
  readonly byNative: ReadonlyMap<string, AccountIdentity>;
}

// Missing means no evidence, null means different reports disagree.
type IdentityEvidence = Map<string, string | null>;

function addEvidence(index: IdentityEvidence, key: string, value: string) {
  const known = index.get(key);
  if (known === undefined) index.set(key, value);
  else if (known !== value) index.set(key, null);
}

function accountKeyResolver(reports: readonly AccountIdentity[]) {
  const workspaces: IdentityEvidence = new Map();
  const profileLogins: IdentityEvidence = new Map();
  for (const { profile, login, workspace } of reports) {
    if (!profile) continue;
    if (login) addEvidence(profileLogins, profile, login);
    if (workspace) addEvidence(workspaces, profile, workspace);
  }
  // A token may identify one workspace even when the email is used in several.
  const resolveProfile = (identity: AccountIdentity): AccountIdentity => {
    const { profile, login, workspace } = identity;
    if (!profile) return identity;
    return {
      ...identity,
      login: login ?? profileLogins.get(profile) ?? profile,
      workspace: workspace ?? workspaces.get(profile) ?? undefined,
    };
  };

  const evidence = reports.map(resolveProfile);
  for (const { login, subscription, workspace } of evidence) {
    if (workspace && login) addEvidence(workspaces, login, workspace);
    if (workspace && subscription) addEvidence(workspaces, subscription, workspace);
  }
  const workspaceFor = (key: string, workspace: string | undefined) =>
    workspace ?? workspaces.get(key);
  const scoped = (key: string, workspace: string | undefined) =>
    workspace ? `${key}:${workspace}` : key;

  // Older servers could pair a setup token with the browser's saved ID. Keep
  // the subscription match unless tokens or emails conflict in that workspace.
  const profiles: IdentityEvidence = new Map();
  const emails: IdentityEvidence = new Map();
  for (const { profile, login, subscription, workspace } of evidence) {
    if (!subscription) continue;
    const scope = workspaceFor(subscription, workspace);
    if (scope === null) continue;
    const key = scoped(subscription, scope);
    if (profile) addEvidence(profiles, key, profile);
    if (login && login !== profile) addEvidence(emails, key, login);
  }
  const subscriptionKey = (key: string, profile: string | null, login: string | null) => {
    if (!profile || (profiles.get(key) !== null && emails.get(key) !== null)) return key;
    return login && login !== profile ? `${key}:${profile}:${login}` : `${key}:${profile}`;
  };

  // A report with only an email or token needs a reader linking that login to the subscription.
  const subscriptions: IdentityEvidence = new Map();
  for (const { login, profile, subscription, workspace } of evidence) {
    if (!login || !subscription) continue;
    const loginWorkspace = workspaceFor(login, workspace);
    const subscriptionWorkspace = workspaceFor(subscription, workspace);
    if (loginWorkspace === null || subscriptionWorkspace === null) continue;
    if (loginWorkspace && subscriptionWorkspace && loginWorkspace !== subscriptionWorkspace)
      continue;
    addEvidence(
      subscriptions,
      scoped(login, loginWorkspace),
      subscriptionKey(scoped(subscription, subscriptionWorkspace), profile, login),
    );
  }

  return (report: AccountReport): string | null => {
    const { login, profile, subscription, workspace } = resolveProfile(accountIdentity(report));
    const key = subscription ?? login;
    if (!key) return null;
    const resolvedWorkspace = workspaceFor(key, workspace);
    if (resolvedWorkspace === null) return null;
    const scopedKey = scoped(key, resolvedWorkspace);
    if (subscription) return subscriptionKey(scopedKey, profile, login);
    const match = subscriptions.get(scopedKey);
    return match === undefined ? scopedKey : match;
  };
}

export function limitAccountWorkspaces(
  presentations: LimitPresentations,
  previous?: LimitAccountWorkspaces,
): LimitAccountWorkspaces {
  const byHub = new Map<string, readonly AccountIdentity[]>();
  const byNative = new Map<string, AccountIdentity>();
  for (const [environmentId, { serverConfig }] of presentations) {
    for (const source of serverConfig?.usageLimitSources ?? []) {
      const key = JSON.stringify([environmentId, source.id]);
      // A successful read replaces evidence, including an empty result. Removed hubs have no entry.
      byHub.set(
        key,
        source.error !== undefined
          ? (previous?.byHub.get(key) ?? [])
          : source.accounts.map(accountIdentity),
      );
    }
    for (const provider of serverConfig?.providers ?? []) {
      if (!provider.enabled) continue;
      const key = JSON.stringify([environmentId, provider.instanceId]);
      const unavailable =
        provider.auth.status === "unknown" ||
        provider.usageLimits?.unavailable?.reason === "probeFailed";
      const current = accountIdentity(nativeReport(provider));
      const prior = previous?.byNative.get(key);
      const changedProfile = provider.auth.profileId && current.profile !== prior?.profile;
      byNative.set(key, unavailable && prior && !changedProfile ? prior : current);
    }
  }
  return {
    resolveKey: accountKeyResolver([...byNative.values(), ...[...byHub.values()].flat()]),
    byHub,
    byNative,
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly identity?: string | undefined;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  /** No environment reporting this account is connected, so its reading cannot refresh now. */
  readonly offline: boolean;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  return [...presentations].flatMap(([environmentId, presentation]) =>
    (presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) =>
      source.kind === "http" && source.quotaAccounts?.length
        ? [
            {
              ...source,
              key: `${environmentId}:${source.id}`,
              label:
                presentations.size > 1
                  ? `${presentation.entry.target.label} · ${source.label}`
                  : source.label,
            },
          ]
        : [],
    ),
  );
}

export function collectLimitAccounts(
  presentations: LimitPresentations,
  workspaces = limitAccountWorkspaces(presentations),
): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const displayName = previous.displayName ?? next.displayName;
    accounts.set(key, {
      ...previous,
      email: previous.email ?? next.email,
      displayName:
        hubEmail &&
        displayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
          ? null
          : displayName,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      offline: previous.offline && next.offline,
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = workspaces.resolveKey;
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      const identity = resolveKey(nativeReport(provider)) ?? undefined;
      const key = identity ?? `${environmentId}:${provider.instanceId}`;
      merge(key, {
        key,
        identity,
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        email: provider.auth.email,
        // A ChatGPT-shared login's label names the connection, not the plan.
        plan: usesChatGptSharing(provider) ? undefined : provider.auth.label,
        accentColor: provider.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        offline: !isConnected(presentation),
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const identity = resolveKey(account) ?? undefined;
        const key =
          identity ??
          `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(key, {
          key,
          identity,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          offline: !isConnected(presentation),
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Where an account's limits are read: the environments it is signed in on, or its hub. */
export function limitAccountLocations(account: LimitAccount): readonly string[] {
  if (account.environments.length > 0) {
    return account.environments.map((environment) => environment.label);
  }
  return account.sourceLabel === null ? [] : [account.sourceLabel];
}

const older = (left: string | null, right: string) =>
  left === null || Date.parse(right) < Date.parse(left) ? right : left;

/**
 * How old the shown limits are: the stalest reading from a connected environment, and apart from
 * it each disconnected environment or hub with the oldest reading it last sent.
 */
export function limitsFreshness(accounts: readonly LimitAccount[]): {
  readonly checkedAt: string | null;
  readonly offline: ReadonlyArray<{ readonly label: string; readonly checkedAt: string }>;
} {
  let checkedAt: string | null = null;
  const offline = new Map<string, string>();
  for (const account of accounts) {
    if (!account.offline) {
      checkedAt = older(checkedAt, account.limits.checkedAt);
      continue;
    }
    const locations = limitAccountLocations(account);
    for (const label of locations.length > 0 ? locations : [String(account.driver)]) {
      offline.set(label, older(offline.get(label) ?? null, account.limits.checkedAt));
    }
  }
  return {
    checkedAt,
    offline: [...offline].map(([label, at]) => ({ label, checkedAt: at })),
  };
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountWorkspaces(presentations).resolveKey;
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        if (shownRows.has(hubRowKey(resolveKey, environmentId, source, account))) continue;
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: typeof t = t,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const noticeLine = (subject: string, notice: string) =>
    resolve(msg("{subject}: {notice}"), { subject, notice });
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message || limits.externalUsage)
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, resolve) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(noticeLine(label(environmentLabel, name), notice));
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.add(noticeLine(label(environmentLabel, source.label), source.error));
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        notices.add(
          resolve(msg("{source}: No accounts reported."), {
            source: label(environmentLabel, source.label),
          }),
        );
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, resolve);
        if (notice !== null)
          notices.add(noticeLine(`${label(environmentLabel, source.label)} · ${name}`, notice));
      }
    }
  }
  return [...notices];
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  /** Each account’s remaining share of the total weighted capacity. */
  readonly remainingShares: readonly { readonly account: LimitAccount; readonly percent: number }[];
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

/**
 * The window closest to running out across providers. Session and weekly allowances gate work, so a
 * provider's monthly spend cap or one-off quota counts only when it reports neither.
 */
export function tightestLimitWindow(pools: readonly LimitPool[], now = -Infinity) {
  let tightest: { readonly pool: LimitPool; readonly window: LimitPoolWindow } | null = null;
  for (const pool of pools) {
    const windows = displayLimitWindows(pool).filter(({ members }) =>
      members.some(({ window }) => (resetMillis(window) ?? Infinity) > now),
    );
    const gating = windows.filter(
      (window) => window.kind === "session" || window.kind === "weekly",
    );
    for (const window of gating.length > 0 ? gating : windows) {
      if (tightest === null || window.remainingPercent < tightest.window.remainingPercent) {
        tightest = { pool, window };
      }
    }
  }
  return tightest;
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const sorted = [...members].sort(
      (left, right) =>
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

/** Every pool shows a relative "checked … ago" label besides any countdown, so either needs the minute clock. */
export function showsRelativeLimitTimes(accounts: readonly LimitAccount[]): boolean {
  return accounts.length > 0;
}

export function findLimitAccountWindow(
  pools: readonly LimitPool[],
  accountKey: string,
  windowId: string,
  kind: LimitPoolWindow["kind"],
) {
  for (const pool of pools) {
    for (const window of displayLimitWindows(pool)) {
      if (window.kind !== kind) continue;
      const member = window.members.find(
        ({ account, window: reading }) =>
          account.key === accountKey && (window.id === windowId || reading.id === windowId),
      );
      if (member !== undefined)
        return {
          account: member.account,
          window: member.window,
          reset: window.resets.find(({ member }) => member.account.key === accountKey),
        };
    }
  }
  return null;
}

function accountSortName(account: LimitAccount): string {
  return (
    account.identity?.slice(account.driver.length + 1) ??
    account.displayName ??
    account.email ??
    account.key
  ).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex ids name slots, so pool by kind; other drivers' ids identify distinct allowances.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.kind === "weekly" &&
            window.usedPercent >= 100 &&
            usageWindowScope(account.driver, window) === "account",
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // Only a stale or missing weekly clock hides when blocked quota becomes usable. Claude drops the
  // session clock while no session runs, and a lapsed one has already refilled before the week.
  if (weeklyReset !== null && weeklyReset > cutoff) {
    if (sessionReset !== null && sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (sessionReset !== null && reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent < 100) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, reported.usedPercent);
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(usedPercent),
      remainingShares: members.map(({ account, window }, index) => ({
        account,
        percent: ((100 - window.usedPercent) * weights[index]!) / totalWeight,
      })),
      remainingPercent: Math.round(100 - usedPercent),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      resets,
    };
  });
  return pools.sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind]);
}

export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: typeof t = t,
): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

const USAGE_LIMIT_ERROR_PERCENT = 10;
const USAGE_LIMIT_WARNING_PERCENT = 25;

export type UsageLimitTone = "error" | "warning" | null;

/** How urgently a window's remaining quota reads, the same on every surface that shows it. */
export function usageLimitTone(remainingPercent: number): UsageLimitTone {
  if (remainingPercent <= USAGE_LIMIT_ERROR_PERCENT) return "error";
  if (remainingPercent <= USAGE_LIMIT_WARNING_PERCENT) return "warning";
  return null;
}

/** The tightest window, only once it is near its limit: quota meters stay hidden until then. */
export function nearLimitWindow(pools: readonly LimitPool[], now = -Infinity) {
  const tightest = tightestLimitWindow(pools, now);
  return tightest && usageLimitTone(tightest.window.remainingPercent) ? tightest : null;
}

export function limitResetTimes(presentations: LimitPresentations): number[] {
  const resets: number[] = [];
  for (const { serverConfig } of presentations.values()) {
    const reports = [
      ...providersWithLimits(serverConfig?.providers ?? []),
      ...(serverConfig?.usageLimitSources ?? []).flatMap(({ accounts }) => accounts),
    ];
    for (const report of reports) {
      for (const window of report.usageLimits?.windows ?? []) {
        const reset = resetMillis(window);
        if (reset !== null) resets.push(reset);
      }
    }
  }
  return resets;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// Bars show quota remaining, so even pace tracks time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** A time left under a minute reads "<1m", so every countdown and expiry keeps its own sentence. */
export function formatDuration(ms: number, resolve: typeof t = t): string {
  const remaining = Math.max(0, ms);
  if (remaining < MINUTE) return resolve(msg("<1m"));
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg("{days}d {hours}h"), { days, hours });
  if (hours > 0) return resolve(msg("{hours}h {minutes}m"), { hours, minutes });
  return resolve(msg("{minutes}m"), { minutes });
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  /** The kind of reset, when the provider names it. */
  readonly label?: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: typeof t = t,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        label: option.label,
        summary: expires
          ? resolve(msg("{label} · {count} left · expires in {expires}"), { ...values, expires })
          : resolve(msg("{label} · {count} left"), values),
        actionLabel: resolve(msg("Use")),
        confirmDescription: resolve(msg("{label}: {description} This cannot be undone."), {
          label: option.label,
          description: option.description,
        }),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg("{count} banked · expires in {expires}"), { count, expires })
              : resolve(msg("{count} banked"), { count })
            : expires
              ? tn(
                  count,
                  "{count} reset credit banked · next expires in {expires}",
                  "{count} reset credits banked · next expires in {expires}",
                  { expires },
                )
              : tn(count, "{count} reset credit banked", "{count} reset credits banked"),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `sentence` reads "Resets in 2h 5m", `after` reads "in 2h 5m",
 * `arrow` reads "↻ 2h 5m", and `duration` is just "2h 5m".
 */
export type ResetsInForm = "full" | "sentence" | "after" | "arrow" | "duration";

export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  form: ResetsInForm = "full",
): string | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) {
    return form === "after" ? t("now") : form === "sentence" ? t("Resets now") : t("resets now");
  }
  const duration = formatDuration(resetsAt - now);
  switch (form) {
    case "duration":
      return duration;
    case "arrow":
      return t("↻ {duration}", { duration });
    case "after":
      return t("in {duration}", { duration });
    case "sentence":
      return t("Resets in {duration}", { duration });
    case "full":
      return t("resets in {duration}", { duration });
  }
}

/**
 * What a window card says about its reset: one account's own reset time, or with several
 * accounts the next reset that hands quota back to the pool.
 */
export function poolResetSummary(
  pool: LimitPoolWindow,
  now: number,
): { readonly text: string; readonly resetsAt: string | null } | null {
  if (pool.columns.length === 1) {
    const window = pool.members[0]?.window;
    const text = window ? formatResetsIn(window, now, "sentence") : null;
    return window?.resetsAt && text ? { text, resetsAt: window.resetsAt } : null;
  }
  const next = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const when = next ? formatResetsIn(next.member.window, now, "after") : null;
  return next && when
    ? {
        text: t("+{percent}% back {when}", { percent: next.restoresPercent, when }),
        resetsAt: null,
      }
    : null;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) ||
        (source.error !== undefined && source.accounts.length === 0),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        source.error !== undefined && source.accounts.length === 0
          ? ["*"]
          : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(
    (source) => source.error !== undefined && source.accounts.length === 0,
  );
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver(
    [
      ...providers.filter((provider) => provider.enabled).map(nativeReport),
      ...sources.flatMap((source) => source.accounts),
    ].map(accountIdentity),
  );
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (!drivers.has(provider.driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { provider, limits: provider.usageLimits };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...limits, resetCredits: shownCredits } : limits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: account.usageLimits,
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

const METERED_AUTH_TYPES: ReadonlySet<string> = new Set(["apiKey", "api-key", "bedrock"]);

export const isCodexCloudAccount = (provider: Pick<ServerProvider, "driver" | "auth">): boolean =>
  provider.driver === "codex" &&
  (provider.auth.type === "amazonBedrock" || provider.auth.type === "gcp");

export const isPayPerUseAccount = (provider: ServerProvider): boolean =>
  provider.billingKind === "payPerUse";

export const hasUsableApiCredit = (provider: ServerProvider, now: number): boolean =>
  provider.payPerUse !== undefined &&
  provider.payPerUse.enabled !== false &&
  provider.payPerUse.configurationError === undefined &&
  provider.payPerUse.balanceState === "available" &&
  Date.parse(provider.payPerUse.cycleEnd) > now;

export const isSubscriptionAccount = (provider: ServerProvider): boolean =>
  !isPayPerUseAccount(provider) &&
  provider.auth.funding !== "metered" &&
  !isCodexCloudAccount(provider) &&
  (provider.auth.type === undefined || !METERED_AUTH_TYPES.has(provider.auth.type));

const hasUsablePlanCapacity = (
  provider: ServerProvider,
  now: number,
  model?: string | null,
): boolean =>
  isSubscriptionAccount(provider) &&
  provider.usageLimits?.usageAllowed !== false &&
  exhaustedUsageWindow(provider, now, model) === undefined;

function planCapacityExpiresAt(
  provider: ServerProvider,
  now: number,
  model?: string | null,
): number {
  const ends = (provider.usageLimits?.windows ?? []).flatMap((window) => {
    if (!usageWindowAppliesToModel(provider, window, model ?? null)) return [];
    const end = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
    return end > now ? [end] : [];
  });
  return ends.length === 0 ? -Infinity : Math.min(...ends);
}

/**
 * Whether a Claude account's next turn should spend its included API credits instead of its
 * subscription plan: true when API credits are enabled and available, and either the plan is
 * limited or the credit grant expires sooner than the plan window.
 */
export function shouldUseClaudeApiCredits(
  provider: ServerProvider,
  now: number,
  model?: string | null,
  planRefused = false,
): boolean {
  if (isPayPerUseAccount(provider)) return true;
  if (!hasUsableApiCredit(provider, now)) return false;
  if (planRefused || !hasUsablePlanCapacity(provider, now, model)) return true;
  const creditEnd = Date.parse(provider.payPerUse!.cycleEnd);
  return creditEnd < planCapacityExpiresAt(provider, now, model);
}

/** Expiring plan windows and API grants precede extra usage; null means no usable allowance. */
export function accountUsageTier(
  provider: ServerProvider,
  now: number,
  model?: string | null,
): 0 | 2 | null {
  if (isPayPerUseAccount(provider)) {
    return hasUsableApiCredit(provider, now) ? 0 : null;
  }
  if (!isSubscriptionAccount(provider)) return null;
  if (hasUsablePlanCapacity(provider, now, model) || hasUsableApiCredit(provider, now)) return 0;
  if (provider.driver !== "claudeAgent") return null;
  const credits = provider.usageLimits?.credits;
  return credits?.unlimited === true || Number(credits?.balance) > 0 ? 2 : null;
}

/** Unknown plan reset times stay ahead of API credit rather than guessing its expiry priority. */
function accountCapacityExpiresAt(
  provider: ServerProvider,
  now: number,
  model?: string | null,
): number {
  if (isPayPerUseAccount(provider))
    return Date.parse(provider.payPerUse?.cycleEnd ?? "") || Infinity;
  const planAvailable = hasUsablePlanCapacity(provider, now, model);
  const creditAvailable = hasUsableApiCredit(provider, now);
  const creditEnd = creditAvailable
    ? Date.parse(provider.payPerUse!.cycleEnd) || Infinity
    : Infinity;
  if (!planAvailable && creditAvailable) return creditEnd;
  const planEnd = planCapacityExpiresAt(provider, now, model);
  return creditAvailable ? Math.min(planEnd, creditEnd) : planEnd;
}

/**
 * Whether an enabled, available subscription account of `driver` has usable plan capacity expiring
 * at or before `cycleEndMs`, so billable API credit checks wait until that plan capacity is used.
 */
export function planCapacityExpiresBeforeApiCredit(
  providers: ReadonlyArray<ServerProvider>,
  driver: ServerProvider["driver"],
  cycleEndMs: number,
  now: number,
): boolean {
  return (
    Number.isFinite(cycleEndMs) &&
    providers.some(
      (entry) =>
        entry.driver === driver &&
        entry.enabled &&
        entry.installed &&
        entry.auth.status === "authenticated" &&
        isProviderAvailable(entry) &&
        !isPayPerUseAccount(entry) &&
        hasUsablePlanCapacity(entry, now) &&
        accountCapacityExpiresAt(entry, now) <= cycleEndMs,
    )
  );
}

export function compareAccountUsagePriority(
  a: ServerProvider,
  b: ServerProvider,
  now: number,
  model?: string | null,
): number {
  const tier = (accountUsageTier(a, now, model) ?? 3) - (accountUsageTier(b, now, model) ?? 3);
  if (tier !== 0) return tier;
  const aEnd = accountCapacityExpiresAt(a, now, model);
  const bEnd = accountCapacityExpiresAt(b, now, model);
  return (
    (aEnd === bEnd ? 0 : aEnd < bEnd ? -1 : 1) ||
    Number(shouldUseClaudeApiCredits(a, now, model)) -
      Number(shouldUseClaudeApiCredits(b, now, model))
  );
}

export type AccountFailoverStatus =
  /** `expiryOrder`: an API account can run, so turns that name it still follow billing order. */
  | { readonly kind: "off"; readonly expiryOrder: boolean }
  /** No account above `active` is limited, so a limited thread moves no further than it. */
  | { readonly kind: "ready"; readonly active: ServerProvider }
  | {
      readonly kind: "switched";
      readonly active: ServerProvider;
      /** Limited accounts above `active`. */
      readonly limited: readonly ServerProvider[];
      /** The first of them back, null when no reset is known. */
      readonly until: string | null;
    }
  | { readonly kind: "exhausted"; readonly until: string | null };

/** When a limited account has room again: its last exhausted window's end, as routing counts it. */
function limitedUntil(provider: ServerProvider, now: number): string | null | undefined {
  if (isPayPerUseAccount(provider))
    return accountUsageTier(provider, now) !== null
      ? undefined
      : (provider.payPerUse?.cycleEnd ?? null);
  if (hasUsableApiCredit(provider, now)) return undefined;
  if (provider.driver === "claudeAgent" && accountUsageTier(provider, now, null) === 2)
    return undefined;
  const limits = provider.usageLimits;
  let latest: number | undefined;
  let earliestPoolEnd: number | undefined;
  let hasLivePoolWindow = false;
  let allPoolWindowsExhausted = true;
  for (const window of limits?.windows ?? []) {
    const end = usageWindowLimitEnd(limits!, window);
    if (end <= now) continue;
    if (usageWindowAppliesToModel(provider, window, null)) {
      if (window.usedPercent >= 100) latest = Math.max(latest ?? end, end);
      continue;
    }
    if (provider.driver === "antigravity") {
      const scope = usageWindowScope(provider.driver, window);
      if (scope === "spending-cap" || scope === "unknown") continue;
      hasLivePoolWindow = true;
      if (window.usedPercent < 100) {
        allPoolWindowsExhausted = false;
      } else {
        earliestPoolEnd = Math.min(earliestPoolEnd ?? end, end);
      }
    }
  }
  const until =
    latest ?? (hasLivePoolWindow && allPoolWindowsExhausted ? earliestPoolEnd : undefined);
  return until === undefined ? undefined : DateTime.formatIso(DateTime.makeUnsafe(until));
}

function earliest(times: ReadonlyArray<string | null>): string | null {
  const known = times.filter((time): time is string => time !== null);
  return known.length === 0
    ? null
    : known.reduce((first, time) => (Date.parse(time) < Date.parse(first) ? time : first));
}

/**
 * Where "Switch accounts at usage limits" sends a limited `driver` thread, judged from the accounts'
 * last-read usage windows. The server also skips an account whose last run stopped on a limit,
 * which clients cannot see. Null when the provider has no second subscription account to switch to.
 */
export function accountFailoverStatus(input: {
  readonly driver: ProviderDriverKind;
  readonly providers: readonly ServerProvider[];
  readonly settings: Pick<
    ServerSettings,
    "failoverLimitedThreads" | "providerInstanceFailoverOrder"
  >;
  readonly now: number;
}): AccountFailoverStatus | null {
  if (!supportsAccountFailover(input.driver)) return null;
  const enabled = input.providers.filter(
    (provider) => provider.driver === input.driver && provider.enabled,
  );
  const planAccounts = [
    ...orderProviderInstancesForFailover(
      input.settings.providerInstanceFailoverOrder,
      enabled.filter(isSubscriptionAccount),
    ),
  ];
  // The server ranks by billing only while an API credit grant can take the work.
  const expiryOrder = enabled.some(
    (account) =>
      (isPayPerUseAccount(account) || hasUsableApiCredit(account, input.now)) &&
      isAccountReady(account),
  );
  if (!input.settings.failoverLimitedThreads) {
    if (planAccounts.length < 2 && !(expiryOrder && planAccounts.length >= 1)) return null;
    return { kind: "off", expiryOrder: expiryOrder && planAccounts.length >= 1 };
  }
  if (planAccounts.length < 2) return null;
  if (expiryOrder) planAccounts.sort((a, b) => compareAccountUsagePriority(a, b, input.now));
  const limited: ServerProvider[] = [];
  const returns: Array<string | null> = [];
  for (const account of planAccounts) {
    if (!isAccountReady(account)) continue;
    const until = limitedUntil(account, input.now);
    if (until === undefined) {
      return limited.length === 0
        ? { kind: "ready", active: account }
        : { kind: "switched", active: account, limited, until: earliest(returns) };
    }
    limited.push(account);
    returns.push(until);
  }
  return limited.length === 0 ? null : { kind: "exhausted", until: earliest(returns) };
}

export interface AccountFailoverEntry {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly driver: ProviderDriverKind;
  readonly status: AccountFailoverStatus;
}

/** Each environment's account switching for every provider that has accounts to switch between. */
export function collectAccountFailover(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly entry: { readonly target: { readonly label: string } };
      readonly serverConfig: {
        readonly providers: readonly ServerProvider[];
        readonly settings: Pick<
          ServerSettings,
          "failoverLimitedThreads" | "providerInstanceFailoverOrder"
        >;
        readonly environment: {
          readonly capabilities: { readonly usageLimitAccountFailover?: boolean | undefined };
        };
      } | null;
    }
  >,
  now: number,
): readonly AccountFailoverEntry[] {
  return [...presentations].flatMap(([environmentId, presentation]) => {
    const config = presentation.serverConfig;
    if (config?.environment.capabilities.usageLimitAccountFailover !== true) return [];
    const drivers = new Set(config.providers.map((provider) => provider.driver));
    return [...drivers].flatMap((driver) => {
      const status = accountFailoverStatus({
        driver,
        providers: config.providers,
        settings: config.settings,
        now,
      });
      return status === null
        ? []
        : [{ environmentId, environmentLabel: presentation.entry.target.label, driver, status }];
    });
  });
}

/** One sentence on where a limited thread goes, shared so web and mobile say the same thing. */
export function describeAccountFailover(
  status: AccountFailoverStatus,
  format: {
    readonly accountName: (account: ServerProvider) => string;
    readonly time: (isoDate: string) => string;
  },
): string {
  switch (status.kind) {
    case "off":
      return status.expiryOrder
        ? t(
            "Switching accounts at usage limits is off, so a thread on a plan account you picked waits for its reset. New turns on a pay-per-use account still use the plan limit or API credit that expires first.",
          )
        : t("Switching accounts at usage limits is off, so a limited thread waits for its reset.");
    case "ready":
      return t("Switching accounts at usage limits is on. {account} is first in line.", {
        account: format.accountName(status.active),
      });
    case "switched": {
      const values = {
        accounts: status.limited.map(format.accountName).join(", "),
        account: format.accountName(status.active),
      };
      const count = status.limited.length;
      return status.until === null
        ? tn(
            count,
            "{accounts} is at its limit, so limited threads continue on {account}.",
            "{accounts} are at their limits, so limited threads continue on {account}.",
            values,
          )
        : tn(
            count,
            "{accounts} is at its limit until {time}, so limited threads continue on {account}.",
            "{accounts} are at their limits, and the first resets {time}. Limited threads continue on {account}.",
            { ...values, time: format.time(status.until) },
          );
    }
    case "exhausted":
      return status.until === null
        ? t("Every account is at its limit, so limited threads wait for a reset.")
        : t("Every account is at its limit, and the first resets {time}.", {
            time: format.time(status.until),
          });
  }
}
