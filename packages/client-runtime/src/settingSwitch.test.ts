import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { autoSettleDays, settingSwitch, type SettingTarget } from "./settingSwitch.ts";

const target = (
  environmentId: string,
  settings: Partial<ServerSettings>,
  projectId: string | null = null,
): SettingTarget => ({
  environment: {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    serverConfig: {},
  },
  projectId: projectId === null ? null : ProjectId.make(projectId),
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
});

describe("settingSwitch", () => {
  it("names the checkout when a project has several on one environment", () => {
    const checkouts = ["main", "review"].map((id) => ({
      environmentId: EnvironmentId.make("studio"),
      id: ProjectId.make(id),
      workspaceRoot: `/work/${id}/`,
    }));
    const state = settingSwitch(
      [
        target("studio", { defaultAutoPull: true }, "main"),
        target("studio", { defaultAutoPull: false }, "review"),
      ],
      (settings) => settings.defaultAutoPull,
      null,
      checkouts,
      mSource,
    );
    expect(state.note).toBe("Mixed · off on review · studio");
  });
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
