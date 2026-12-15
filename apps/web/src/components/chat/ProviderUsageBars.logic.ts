import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";

export interface ProviderUsageBar {
  readonly kind: "session" | "weekly";
  readonly label: string;
  /** Width of the bar, in the direction the usage setting displays (used or remaining). */
  readonly percent: number;
  readonly resetsAt: string | undefined;
}

export interface ProviderUsageBars {
  readonly session: ProviderUsageBar | null;
  readonly weekly: ProviderUsageBar | null;
}

// Claude's per-model weekly windows ("seven_day_<model>"), Antigravity's per-family buckets
// ("gemini-5h", "3p-weekly") and OpenCode's Go plan windows ("go_rolling") each cover only part of
// the account. The bars stand for the whole
// account, so they skip those and show nothing when no account-wide window exists.
const SCOPED_WINDOW_ID = /^(seven_day_|gemini-|3p-|go_)/;

function accountWindow(windows: readonly ServerProviderUsageWindow[], kind: "session" | "weekly") {
  return windows.find(
    (window) =>
      window.kind === kind &&
      window.modelIds === undefined &&
      window.providerIds === undefined &&
      !SCOPED_WINDOW_ID.test(window.id),
  );
}

function toBar(
  window: ServerProviderUsageWindow | undefined,
  kind: "session" | "weekly",
  showUsed: boolean,
): ProviderUsageBar | null {
  return window
    ? {
        kind,
        label: window.label,
        percent: usageLimitDisplayPercent(remainingPercent(window), showUsed),
        resetsAt: window.resetsAt,
      }
    : null;
}

export function providerUsageBars(
  limits: ServerProviderUsageLimits | undefined,
  showUsed: boolean,
): ProviderUsageBars | null {
  if (!limits) return null;
  const session = toBar(accountWindow(limits.windows, "session"), "session", showUsed);
  const weekly = toBar(accountWindow(limits.windows, "weekly"), "weekly", showUsed);
  return session || weekly ? { session, weekly } : null;
}
