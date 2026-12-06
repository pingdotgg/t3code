import type { ModelSelection, ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";

export interface ModelHeaderUsage {
  readonly percent: number;
  readonly windowLabel: string;
}

const FIVE_HOUR_WINDOW_MINS = 300;
const WEEKLY_WINDOW_MINS = 10_080;

function isWindowApplicable(
  provider: ServerProvider,
  windows: readonly ServerProviderUsageWindow[],
  window: ServerProviderUsageWindow,
  model: string,
): boolean {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  switch (provider.driver) {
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

function pickPreferred(
  windows: readonly ServerProviderUsageWindow[],
  predicate: (window: ServerProviderUsageWindow) => boolean,
): ServerProviderUsageWindow | undefined {
  const matches = windows.filter(predicate);
  return matches.find(isModelOrProviderSpecific) ?? matches[0];
}

function isExpiredWindow(window: ServerProviderUsageWindow, now: number): boolean {
  if (window.resetsAt === undefined) return false;
  const resetsAtMs = Date.parse(window.resetsAt);
  return Number.isFinite(resetsAtMs) && resetsAtMs <= now;
}

/**
 * Picks the single usage ring percentage to show in the chat header for the active model:
 * prefers a current 5-hour/session window when present, otherwise falls back to a current
 * weekly window, and hides the ring when no current reading is available.
 */
export function selectModelHeaderUsageWindow(
  providers: readonly ServerProvider[] | undefined,
  modelSelection: ModelSelection | null | undefined,
  now: number,
): ModelHeaderUsage | null {
  if (!providers || !modelSelection) return null;
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  const windows = provider?.usageLimits?.windows;
  if (!provider || !windows || windows.length === 0) return null;

  const applicable = windows.filter(
    (window) =>
      !isExpiredWindow(window, now) &&
      isWindowApplicable(provider, windows, window, modelSelection.model),
  );
  if (applicable.length === 0) return null;

  const selected =
    pickPreferred(applicable, isFiveHourWindow) ?? pickPreferred(applicable, isWeeklyWindow);
  if (!selected) return null;

  return {
    percent: Math.round(Math.max(0, Math.min(100, selected.usedPercent))),
    windowLabel: selected.label,
  };
}
