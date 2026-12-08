import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  backgroundActivityOverrideSettings,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});

describe("backgroundActivityOverrideSettings", () => {
  it.each<[string, Partial<ServerSettings>]>([
    ["legacy performance profile", { backgroundActivityProfile: "performance" }],
    [
      "custom profile based on performance",
      {
        backgroundActivity: {
          schemaVersion: 1,
          profile: "custom",
          baseProfile: "performance",
          overrides: { automaticGitFetchInterval: Duration.seconds(45) },
        },
      },
    ],
  ])("resetting the health check interval keeps the base profile of a %s", (_, patch) => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, ...patch };
    const resolved = resolveServerBackgroundActivitySettings(settings);
    const { backgroundActivity } = backgroundActivityOverrideSettings(
      settings.backgroundActivity,
      resolved,
      { providerHealthRefreshInterval: undefined },
    );

    expect(
      resolveServerBackgroundActivitySettings({ ...settings, backgroundActivity }),
    ).toStrictEqual({
      ...resolved,
      providerHealthRefreshInterval: getBackgroundActivityPresetSettings(resolved.profile)
        .providerHealthRefreshInterval,
    });
  });
});
