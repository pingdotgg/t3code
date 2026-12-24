import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { allowedSettingChanges, autoSettleDays, type SettingTarget } from "./settingSwitch.ts";

const target = (environmentId: string, settings: Partial<ServerSettings>): SettingTarget => ({
  environment: {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    serverConfig: {},
  },
  projectId: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
});

const access = (...readOnly: ReadonlyArray<string>) => ({
  projectSelected: false,
  canWrite: (environmentId: EnvironmentId) => !readOnly.includes(environmentId),
});

describe("allowedSettingChanges", () => {
  it("leaves out read-only environments, and a locked setting only where it is locked", () => {
    const patch = { defaultAutoPull: true, keepAwakeWhileAgentsWork: true };
    const mac = target("mac", {});
    const managed = target("managed", {});
    const locked: SettingTarget = {
      ...managed,
      environment: {
        ...managed.environment,
        serverConfig: {
          managedPolicy: { organization: "Acme", lockedSettings: ["defaultAutoPull"] },
        },
      },
    };
    expect(
      allowedSettingChanges([mac, locked, target("guest", {})], patch, access("guest")),
    ).toEqual([
      { targets: [mac], patch },
      { targets: [locked], patch: { keepAwakeWhileAgentsWork: true } },
    ]);
  });
});

describe("autoSettleDays", () => {
  it("offers the counts in use where they can be changed", () => {
    const targets = [30, 7, 7, 90].map((days, index) =>
      target(`env-${index}`, { sidebarAutoSettleAfterDays: days }),
    );
    expect(autoSettleDays(targets, access("env-3"))).toEqual({
      days: 30,
      inUse: [7, 30],
      onEverywhere: true,
      disabled: false,
    });
  });

  it("keeps the count already in use when turning it on for the rest", () => {
    const off = target("laptop", { sidebarAutoSettleAfterDays: null });
    const on = target("studio", { sidebarAutoSettleAfterDays: 14 });
    expect(autoSettleDays([off, on], access())).toMatchObject({ days: 14, onEverywhere: false });
  });
});
