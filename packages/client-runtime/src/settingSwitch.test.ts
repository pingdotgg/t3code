import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { autoSettleDays, type SettingTarget } from "./settingSwitch.ts";

const target = (environmentId: string, settings: Partial<ServerSettings>): SettingTarget => ({
  environment: {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    serverConfig: {},
  },
  projectId: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
});

describe("autoSettleDays", () => {
  it("keeps the count already in use when turning it on for the rest", () => {
    const off = target("laptop", { sidebarAutoSettleAfterDays: null });
    const on = target("studio", { sidebarAutoSettleAfterDays: 14 });
    expect(autoSettleDays([off, on], null)).toEqual({
      days: 14,
      onEverywhere: false,
      differing: [],
    });
  });

  it("names the environments with another count", () => {
    const targets = [7, 7, 30].map((days, index) =>
      target(`env-${index}`, { sidebarAutoSettleAfterDays: days }),
    );
    expect(autoSettleDays(targets, null)).toEqual({
      days: 7,
      onEverywhere: true,
      differing: ["env-2"],
    });
  });
});
