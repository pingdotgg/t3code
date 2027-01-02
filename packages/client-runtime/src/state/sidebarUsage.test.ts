import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveSidebarUsageProviderRows,
  sameSidebarUsageProviders,
  SIDEBAR_USAGE_PROVIDER_DRIVERS,
  sidebarUsageWindow,
} from "./sidebarUsage.ts";

const environmentId = "local" as EnvironmentId;
const weekly = { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 32 } as const;

function provider(driver: string, usedPercent: number, includeWeekly = true): ServerProvider {
  return {
    driver,
    instanceId: `${driver}-instance`,
    displayName: `${driver} account`,
    usageLimits: {
      checkedAt: "2027-01-02T00:00:00.000Z",
      windows: [
        { id: "session", kind: "session", label: "5-hour", usedPercent },
        ...(includeWeekly ? [weekly] : []),
      ],
    },
  } as unknown as ServerProvider;
}

describe("sidebar usage providers", () => {
  it("compares selected provider families by contents without depending on order", () => {
    expect(sameSidebarUsageProviders(["codex", "grok"], ["grok", "codex"])).toBe(true);
    expect(sameSidebarUsageProviders(["codex"], ["codex", "grok"])).toBe(false);
    expect(sameSidebarUsageProviders(["codex", "codex"], ["codex", "grok"])).toBe(false);
  });

  it("defaults to Codex and renders all supported families together from their reported windows", () => {
    expect(DEFAULT_CLIENT_SETTINGS.sidebarUsageProviders).toEqual(["codex"]);

    const providers = SIDEBAR_USAGE_PROVIDER_DRIVERS.map((driver, index) =>
      provider(driver, index * 10),
    );
    providers.push(provider("qwen", 99));
    const rows = resolveSidebarUsageProviderRows(
      new Map([[environmentId, providers]]),
      new Map([[environmentId, "Local"]]),
      SIDEBAR_USAGE_PROVIDER_DRIVERS,
    );

    expect(rows).toHaveLength(6);
    expect(rows.map((row) => row.driver)).toEqual(SIDEBAR_USAGE_PROVIDER_DRIVERS);
    expect(rows.map((row) => row.session?.usedPercent)).toEqual([0, 10, 20, 30, 40, 50]);
    expect(rows[0]?.providerLabel).not.toBe("codex");
    expect(rows.every((row) => row.weekly?.id === "weekly")).toBe(true);
    expect(rows.every((row) => row.environmentLabel === "Local")).toBe(true);
  });

  it("honors each provider toggle without hiding enabled providers that lack one window kind", () => {
    const rows = resolveSidebarUsageProviderRows(
      new Map([
        [environmentId, [provider("codex", 11), provider("grok", 22, false), provider("muse", 33)]],
      ]),
      new Map(),
      ["codex", "grok"],
    );

    expect(rows.map((row) => row.driver)).toEqual(["codex", "grok"]);
    expect(rows[0]?.weekly?.usedPercent).toBe(32);
    expect(rows[1]?.session?.usedPercent).toBe(22);
    expect(rows[1]?.weekly).toBeNull();
  });

  it("does not invent windows for an enabled provider with no quota report", () => {
    const noReport = { ...provider("claudeAgent", 0), usageLimits: undefined } as ServerProvider;
    expect(
      resolveSidebarUsageProviderRows(new Map([[environmentId, [noReport]]]), new Map(), [
        "claudeAgent",
      ]),
    ).toEqual([]);
  });

  it("selects windows only by the reported session or weekly kind", () => {
    expect(sidebarUsageWindow([weekly], "session")).toBeNull();
    expect(sidebarUsageWindow([weekly], "weekly")).toBe(weekly);
  });
});
