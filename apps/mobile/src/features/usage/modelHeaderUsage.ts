import type {
  ModelSelection,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { hubRoutes, instanceHubs, remainingPercent } from "@t3tools/shared/usageLimits";

import { antigravityQuotaWindow, isAntigravitySource, quotaReadingOutdated } from "./quotaPace";
import { httpWindowPreferenceKey, isRawProviderWindowHidden } from "./usageLimitsPreferences";

interface ModelHeaderUsage {
  /** Remaining quota percentage (0-100), matching Usage Limits and Widgets. */
  readonly percent: number;
  readonly windowLabel: string;
  readonly driver: ServerProvider["driver"];
}

interface ModelHeaderUsageOptions {
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly hiddenWindows?: ReadonlySet<string> | undefined;
}

interface CandidateWindow {
  readonly window: ServerProviderUsageWindow;
  readonly outdated: boolean;
  readonly hidden: boolean;
}

const FIVE_HOUR_WINDOW_MINS = 300;
const WEEKLY_WINDOW_MINS = 10_080;

function isAntigravityWindowApplicable(window: ServerProviderUsageWindow, model: string): boolean {
  const lower = model.toLowerCase();
  const isThirdParty =
    /^(claude|gpt|openai|anthropic)([-_/]|$)/.test(lower) ||
    lower.includes("claude") ||
    lower.includes("gpt");
  const isGemini = !isThirdParty && (lower.startsWith("gemini") || lower.includes("neon"));
  const pool =
    window.id.match(/^(gemini|3p)-/)?.[1] ??
    (/\b(claude|gpt|3p)\b/i.test(`${window.id} ${window.label}`) ? "3p" : undefined) ??
    (/\bgemini\b/i.test(`${window.id} ${window.label}`) ? "gemini" : undefined);
  if (pool === undefined) return true;
  if (isThirdParty) return pool === "3p";
  if (isGemini) return pool === "gemini";
  return true;
}

/** Matches `displayLimitWindows` in `@t3tools/shared/usageLimits` so hidden Cursor totals never leak into the header ring. */
function filterSuppressedDriverWindows(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
): readonly ServerProviderUsageWindow[] {
  if (driver !== "cursor") return windows;
  const hasAuto = windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = windows.some((window) => window.id === "apiPercentUsed");
  const total = windows.find((window) => window.id === "totalPercentUsed");
  const auto = windows.find((window) => window.id === "autoPercentUsed");
  const duplicateTotal =
    windows.length === 2 &&
    total !== undefined &&
    auto !== undefined &&
    total.kind === auto.kind &&
    total.usedPercent === auto.usedPercent &&
    total.resetsAt === auto.resetsAt;
  const hideTotal = (hasAuto && hasApi) || duplicateTotal;
  return hideTotal ? windows.filter((window) => window.id !== "totalPercentUsed") : windows;
}

function isWindowApplicable(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
  window: ServerProviderUsageWindow,
  model: string,
): boolean {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  switch (driver) {
    case "antigravity":
      return isAntigravityWindowApplicable(window, model);
    case "codex": {
      const hasPlanWindows = windows.some(
        (candidate) => candidate.id === "primary" || candidate.id === "secondary",
      );
      return window.id !== "individual" || !hasPlanWindows;
    }
    case "opencode":
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    case "cursor": {
      const usesAutoPool = /^(auto|default|grok|composer)/.test(model);
      return usesAutoPool ? true : window.id !== "autoPercentUsed";
    }
    default:
      return true;
  }
}

function isModelOrProviderSpecific(window: ServerProviderUsageWindow): boolean {
  return (
    (window.modelIds !== undefined && window.modelIds.length > 0) ||
    (window.providerIds !== undefined && window.providerIds.length > 0)
  );
}

function isFiveHourWindow(window: ServerProviderUsageWindow): boolean {
  return window.kind === "session" || window.windowDurationMins === FIVE_HOUR_WINDOW_MINS;
}

function isWeeklyWindow(window: ServerProviderUsageWindow): boolean {
  return window.kind === "weekly" || window.windowDurationMins === WEEKLY_WINDOW_MINS;
}

function pickPreferredCandidate(
  candidates: readonly CandidateWindow[],
  predicate: (window: ServerProviderUsageWindow) => boolean,
): CandidateWindow | undefined {
  const matches = candidates.filter((entry) => predicate(entry.window));
  return matches.find((entry) => isModelOrProviderSpecific(entry.window)) ?? matches[0];
}

function pickBestCandidate(candidates: readonly CandidateWindow[]): CandidateWindow | undefined {
  return (
    pickPreferredCandidate(candidates, isFiveHourWindow) ??
    pickPreferredCandidate(candidates, isWeeklyWindow) ??
    pickPreferredCandidate(candidates, () => true)
  );
}

function buildDriverCandidates(
  driver: ServerProvider["driver"],
  rawWindows: readonly ServerProviderUsageWindow[],
  checkedAt: string,
  failed: boolean,
  model: string,
  now: number,
  hiddenWindows: ReadonlySet<string> | undefined,
): readonly CandidateWindow[] {
  const visibleByDriver = filterSuppressedDriverWindows(driver, rawWindows);
  return visibleByDriver
    .filter((window) => isWindowApplicable(driver, visibleByDriver, window, model))
    .map((window) => ({
      window,
      outdated: quotaReadingOutdated(window, checkedAt, now, failed),
      hidden: isRawProviderWindowHidden(driver, window, hiddenWindows),
    }));
}

function collectHttpSourceCandidates(
  provider: ServerProvider,
  model: string,
  now: number,
  options: ModelHeaderUsageOptions | undefined,
): readonly CandidateWindow[] {
  const sources = options?.usageLimitSources;
  if (!sources || sources.length === 0) return [];

  const httpSources = sources
    .filter((source) => source.kind === "http" && (source.quotaAccounts?.length ?? 0) > 0)
    .sort((left, right) => (Date.parse(right.checkedAt) || 0) - (Date.parse(left.checkedAt) || 0));

  const mapAccount = (
    source: UsageLimitSourceSnapshots[number],
    account: NonNullable<UsageLimitSourceSnapshots[number]["quotaAccounts"]>[number],
    isAntigravity: boolean,
  ): readonly CandidateWindow[] => {
    const normalized = account.windows.map((window) =>
      antigravityQuotaWindow(window, isAntigravity),
    );
    const filtered = filterSuppressedDriverWindows(provider.driver, normalized);
    const failed = Boolean(source.error);
    return filtered
      .filter((window) => isWindowApplicable(provider.driver, filtered, window, model))
      .map((window) => ({
        window,
        outdated: quotaReadingOutdated(window, source.checkedAt, now, failed),
        hidden:
          options?.hiddenWindows?.has(httpWindowPreferenceKey(source.id, account.id, window)) ??
          false,
      }));
  };

  // 1. Honor explicit providerInstanceId bindings on any driver first.
  for (const source of httpSources) {
    const isAntigravity = isAntigravitySource(source.id, source.label);
    for (const account of source.quotaAccounts ?? []) {
      if (account.providerInstanceId !== provider.instanceId) continue;
      const candidates = mapAccount(source, account, isAntigravity);
      if (candidates.length > 0) return candidates;
    }
  }

  // 2. Fall back to unbound Antigravity HTTP accounts only when no explicit binding matched.
  if (provider.driver === "antigravity") {
    for (const source of httpSources) {
      if (!isAntigravitySource(source.id, source.label)) continue;
      for (const account of source.quotaAccounts ?? []) {
        if (account.providerInstanceId !== undefined) continue;
        const candidates = mapAccount(source, account, true);
        if (candidates.length > 0) return candidates;
      }
    }
  }

  return [];
}

function collectCandidateWindows(
  provider: ServerProvider,
  model: string,
  now: number,
  options: ModelHeaderUsageOptions | undefined,
): readonly CandidateWindow[] {
  const directLimits = provider.usageLimits;
  if (directLimits && directLimits.windows.length > 0) {
    const directCandidates = buildDriverCandidates(
      provider.driver,
      directLimits.windows,
      directLimits.checkedAt,
      directLimits.unavailable?.reason === "probeFailed",
      model,
      now,
      options?.hiddenWindows,
    );
    if (directCandidates.length > 0) return directCandidates;
  }

  const sources = options?.usageLimitSources;
  if (sources && sources.length > 0) {
    // Only consult hub accounts belonging to the hubs this provider instance routes through.
    const hubs = instanceHubs(provider, sources);
    if (hubs.length > 0) {
      const routes = hubRoutes(hubs, provider.driver, model);
      const matchingAccounts = hubs
        .flatMap((source) =>
          source.accounts
            .filter((account) => routes(account) && account.usageLimits.windows.length > 0)
            .map((account) => ({
              source,
              account,
              checkedAtMs: Date.parse(account.usageLimits.checkedAt) || 0,
            })),
        )
        .sort((left, right) => right.checkedAtMs - left.checkedAtMs);

      for (const { source, account } of matchingAccounts) {
        const candidates = buildDriverCandidates(
          account.driver,
          account.usageLimits.windows,
          account.usageLimits.checkedAt,
          account.usageLimits.unavailable?.reason === "probeFailed" || Boolean(source.error),
          model,
          now,
          options?.hiddenWindows,
        );
        if (candidates.length > 0) return candidates;
      }
    }

    const httpCandidates = collectHttpSourceCandidates(provider, model, now, options);
    if (httpCandidates.length > 0) return httpCandidates;
  }

  return [];
}

/**
 * Picks the single usage ring percentage to show in the chat header for the active model:
 * returns remaining quota % (matching Usage Limits and Widgets), prefers a fresh visible
 * 5-hour/session window when present, falls back to weekly then monthly/other, and consults
 * routed hubs or bound HTTP quota sources when the provider has no inline windows.
 */
export function selectModelHeaderUsageWindow(
  providers: readonly ServerProvider[] | undefined,
  modelSelection: ModelSelection | null | undefined,
  now: number,
  options?: ModelHeaderUsageOptions,
): ModelHeaderUsage | null {
  if (!providers || !modelSelection) return null;
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  if (!provider) return null;

  const candidates = collectCandidateWindows(provider, modelSelection.model, now, options);
  const currentVisible = candidates.filter((entry) => !entry.hidden && !entry.outdated);
  const selected = pickBestCandidate(currentVisible);
  if (!selected) return null;

  return {
    percent: remainingPercent(selected.window),
    windowLabel: selected.window.label,
    driver: provider.driver,
  };
}

/**
 * Whether opening a thread should trigger a throttled background limits refresh because
 * the active model has no applicable usage windows yet, or its preferred visible window
 * is expired/stale (even if a lower-priority fallback window is still shown in the ring).
 */
export function needsModelHeaderUsageRefresh(
  providers: readonly ServerProvider[] | undefined,
  modelSelection: ModelSelection | null | undefined,
  now: number,
  options?: ModelHeaderUsageOptions,
): boolean {
  if (!providers || !modelSelection) return false;
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  if (!provider) return false;

  const candidates = collectCandidateWindows(provider, modelSelection.model, now, options);
  if (candidates.length === 0) return true;

  const visible = candidates.filter((entry) => !entry.hidden);
  if (visible.length === 0) return false;

  const preferred = pickBestCandidate(visible);
  return preferred === undefined || preferred.outdated;
}
