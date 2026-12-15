import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";

export interface ProviderUsageBar {
  readonly label: string;
  /** Width of the bar, in the direction the usage setting displays (used or remaining). */
  readonly percent: number;
  readonly resetsAt: string | undefined;
}

export interface ProviderUsageBars {
  readonly session: ProviderUsageBar | null;
  readonly weekly: ProviderUsageBar | null;
}

// A window limited to certain models is not the account-wide reading the bars stand for.
function accountWindow(windows: readonly ServerProviderUsageWindow[], kind: "session" | "weekly") {
  return windows.find((window) => window.kind === kind && window.modelIds === undefined);
}

function toBar(window: ServerProviderUsageWindow | undefined, showUsed: boolean) {
  return window
    ? {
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
  const session = toBar(accountWindow(limits.windows, "session"), showUsed);
  const weekly = toBar(accountWindow(limits.windows, "weekly"), showUsed);
  return session || weekly ? { session, weekly } : null;
}
