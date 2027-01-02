import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

export const SIDEBAR_USAGE_PROVIDER_DRIVERS = [
  "codex",
  "claudeAgent",
  "grok",
  "antigravity",
  "opencode",
  "muse",
] as const;

export type SidebarUsageProviderDriver = (typeof SIDEBAR_USAGE_PROVIDER_DRIVERS)[number];

export function sameSidebarUsageProviders(
  left: readonly SidebarUsageProviderDriver[],
  right: readonly SidebarUsageProviderDriver[],
): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((driver) => rightSet.has(driver));
}

export interface SidebarUsageProviderRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly driver: SidebarUsageProviderDriver;
  readonly providerLabel: string;
  readonly windows: readonly ServerProviderUsageWindow[];
}

export function sidebarUsageWindows(
  windows: readonly ServerProviderUsageWindow[] | undefined,
  kind: "session" | "weekly",
): readonly ServerProviderUsageWindow[] {
  return windows?.filter((window) => window.kind === kind) ?? [];
}

/** Only render quota windows T3 actually reports for a selected provider family. */
export function resolveSidebarUsageProviderRows(
  providersByEnvironment: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
  enabledDrivers: ClientSettings["sidebarUsageProviders"],
): readonly SidebarUsageProviderRow[] {
  const enabled = new Set(enabledDrivers);
  const rows: SidebarUsageProviderRow[] = [];

  for (const [environmentId, providers] of providersByEnvironment) {
    const environmentLabel = environmentLabels.get(environmentId) ?? String(environmentId);
    for (const provider of providers) {
      if (!enabled.has(provider.driver as SidebarUsageProviderDriver)) continue;
      const session = sidebarUsageWindows(provider.usageLimits?.windows, "session");
      const weekly = sidebarUsageWindows(provider.usageLimits?.windows, "weekly");
      const windows = [...session, ...weekly];
      if (windows.length === 0) continue;
      rows.push({
        key: `${environmentId}:${provider.instanceId}`,
        environmentId,
        environmentLabel,
        driver: provider.driver as SidebarUsageProviderDriver,
        providerLabel: resolveProviderInstanceDisplayName(provider),
        windows,
      });
    }
  }

  return rows;
}
