import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  ProjectId,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";

import {
  clampAutoSettleDays,
  planAutoSettleSettingsSync,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  toggleSettingsEnvironment,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";

function makeConfig(
  overrides: Partial<ServerSettings> = {},
  capabilities: Record<string, unknown> = {},
): ServerConfig {
  return {
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides },
    providers: [],
    environment: {
      environmentId: EnvironmentId.make("env-a"),
      label: "Mac",
      serverVersion: "1.0.0",
      platform: { os: "darwin", arch: "arm64" },
      capabilities,
    },
  } as unknown as ServerConfig;
}

describe("scopedServerSettings", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const proj1 = ProjectId.make("proj-1");

  it("plans project-scoped overrides and clears them back to environment defaults", () => {
    const envs = [
      {
        environmentId: envA,
        label: "Studio",
        serverConfig: makeConfig({
          branchNamingMode: "static",
          branchNamePrefix: "t3/",
          projectSettingsOverrides: {
            [proj1]: { branchNamePrefix: "feat/" },
          },
        }),
      },
    ];
    const targets = resolveMobileSettingsTargets(envs, [{ environmentId: envA, id: proj1 }]);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.settings.branchNamePrefix).toBe("feat/");
    expect(targets[0]?.sources.branchNamePrefix).toBe("project");

    const patchWrites = planMobileScopedSettingsPatch(targets, true, {
      branchNameInstructions: "Use ticket IDs",
    });
    expect(patchWrites).toEqual([
      {
        environmentId: envA,
        patch: {
          projectSettingsOverrides: {
            [proj1]: { branchNamePrefix: "feat/", branchNameInstructions: "Use ticket IDs" },
          },
        },
      },
    ]);

    const clearWrites = planMobileScopedSettingsClear(targets, ["branchNamePrefix"]);
    expect(clearWrites).toEqual([
      {
        environmentId: envA,
        patch: {
          projectSettingsOverrides: {
            [proj1]: null,
          },
        },
      },
    ]);
  });

  it("detects mixed settings and cross-environment auto-settle mismatches", () => {
    const envs = [
      {
        environmentId: envA,
        label: "Mac",
        serverConfig: makeConfig({
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: 7,
        }),
      },
      {
        environmentId: envB,
        label: "Linux",
        serverConfig: makeConfig({
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: 14,
        }),
      },
    ];
    const targets = resolveMobileSettingsTargets(envs, null);
    expect(uniformMobileSetting(targets, "sidebarAutoSettleOnMerge")).toBe(true);
    expect(uniformMobileSetting(targets, "sidebarAutoSettleAfterDays")).toBeNull();

    const sync = planAutoSettleSettingsSync(
      { environmentId: envA, projectId: null, settings: targets[0]!.settings },
      targets.map((t) => ({
        environmentId: t.environment.environmentId,
        projectId: t.projectId,
        label: t.environment.label,
        settings: t.settings,
      })),
    );
    expect(sync.patch).toEqual({ sidebarAutoSettleAfterDays: 7, sidebarAutoSettleOnMerge: true });
    expect(sync.mismatches.map((m) => m.label)).toEqual(["Linux"]);
  });

  it("toggles environment filter and clamps auto-settle days", () => {
    const available = [{ environmentId: envA }, { environmentId: envB }];
    const toggled = toggleSettingsEnvironment(null, available, envA);
    expect(toggled ? [...toggled] : null).toEqual([envB]);
    expect(toggleSettingsEnvironment(toggled, available, envA)).toBeNull();
    expect(clampAutoSettleDays(0)).toBe(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS);
    expect(clampAutoSettleDays(999)).toBe(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS);
    expect(clampAutoSettleDays(14.4)).toBe(14);
  });

  it("translates idleCompaction patches and gates telemetryEnabled by capability", () => {
    const modern = {
      environmentId: envA,
      label: "Mac",
      serverConfig: makeConfig(
        { idleCompaction: "beforeCacheExpires" },
        { telemetrySetting: true },
      ),
    };
    const legacy = {
      environmentId: envB,
      label: "Legacy",
      serverConfig: makeConfig({ idleCompaction: undefined, compactIdleThreads: true }, {}),
    };
    const targets = resolveMobileSettingsTargets([modern, legacy], null);

    expect(planServerSettingsWrites(targets, false, { idleCompaction: "onReturn" })).toEqual([
      { environmentId: envA, patch: { idleCompaction: "onReturn" } },
      { environmentId: envB, patch: { compactIdleThreads: false } },
    ]);

    expect(planServerSettingsWrites(targets, false, { telemetryEnabled: false })).toEqual([
      { environmentId: envA, patch: { telemetryEnabled: false } },
    ]);
  });
});
