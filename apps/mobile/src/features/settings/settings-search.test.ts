import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [
      { id: "account", label: "T3 Account" },
      { id: "SettingsEnvironments", label: "Environments" },
    ],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Chat" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  { title: "Preferences", rows: [{ id: "SettingsOrganization", label: "General" }] },
  {
    title: "Code",
    rows: [
      { id: "SettingsProjectOverview", label: "Projects" },
      { id: "SettingsWorktrees", label: "Worktrees" },
    ],
  },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
      { id: "SettingsThreads", label: "Threads" },
      { id: "SettingsEnvironmentMaintenance", label: "Maintenance" },
      { id: "SettingsLabs", label: "Labs" },
    ],
  },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "vibration", expected: [["Interface", ["Chat"]]] },
    { query: "haptics", expected: [["Interface", ["Chat"]]] },
    { query: "opening threads", expected: [["Interface", ["Chat"]]] },
    { query: "read aloud", expected: [["Interface", ["Voice"]]] },
    { query: "unarchive project", expected: [["Code", ["Projects"]]] },
    { query: "automatic updates", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "status checks", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "compact idle threads", expected: [["Server settings", ["Provider accounts"]]] },
    {
      query: "server settings",
      expected: [
        [
          "Server settings",
          ["Provider accounts", "Source control & issues", "Threads", "Maintenance", "Labs"],
        ],
      ],
    },
    { query: "pull request routing", expected: [["Connections", ["Environments"]]] },
    { query: "usage sources", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "text generators", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "issue trackers", expected: [["Server settings", ["Source control & issues"]]] },
    { query: "inactive threads", expected: [["Server settings", ["Threads"]]] },
    { query: "keep awake", expected: [["Server settings", ["Maintenance"]]] },
    { query: "thread groups", expected: [["Server settings", ["Labs"]]] },
    { query: "boring sidebar", expected: [["Preferences", ["General"]]] },
    { query: "fast worktree checkout", expected: [["Code", ["Worktrees"]]] },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });
});
