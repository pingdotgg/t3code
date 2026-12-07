import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

describe("filterSettingsSections", () => {
  it.each([
    ["tool calls in chat", "SettingsFollowUp"],
    ["default permissions", "SettingsPermissions"],
    ["drafts", "SettingsClientStorage"],
    ["archived", "SettingsClientStorage"],
    ["diagnostics", "SettingsAdvanced"],
    ["subscription", "SettingsUsage"],
  ])("finds %s in its Phase 7 destination", (query, expected) => {
    const rows = [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Conversations" },
      { id: "SettingsPermissions", label: "Permissions" },
      { id: "SettingsClientStorage", label: "Data & Storage" },
      { id: "SettingsAdvanced", label: "Advanced" },
      { id: "SettingsAbout", label: "About" },
      { id: "SettingsUsage", label: "Usage" },
    ];
    expect(filterSettingsSections([{ rows }], query).flatMap((section) => section.rows)).toEqual([
      rows.find((row) => row.id === expected),
    ]);
  });
});
