import { describe, expect, it } from "vite-plus/test";
import { translateUi } from "@t3tools/shared/uiLocale";
import { mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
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
  { title: "Code", rows: [{ id: "SettingsProjectOverview", label: "Projects" }] },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
  { title: "Threads", rows: [{ id: "SettingsThreads", label: "Threads" }] },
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
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });

  it("finds thread groups and background compaction on the Threads page", () => {
    expect(visible("Thread groups")).toEqual([["Threads", ["Threads"]]]);
    expect(visible("Background compaction")).toEqual([["Threads", ["Threads"]]]);
    expect(visible("suggest next prompt")).toEqual([
      ["Interface", ["Chat"]],
      ["Threads", ["Threads"]],
    ]);
    expect(visible("tab complete")).toEqual([["Threads", ["Threads"]]]);
  });

  it("finds Tools by mcp gateway keyword", () => {
    const sections = [{ rows: [{ id: "SettingsTools", label: "Tools" }] }];
    expect(filterSettingsSections(sections, "mcp gateway")).toEqual(sections);
  });

  it("drops sections that start empty", () => {
    expect(filterSettingsSections([{ rows: [] }, ...SECTIONS], "").length).toBe(SECTIONS.length);
  });

  it("matches translated labels and their English aliases", () => {
    const sections = [{ rows: [{ id: "SettingsSkills", label: "Skills" }] }];
    const t = translateUi.bind(null, "zh-CN");
    for (const query of ["技能", "技能管理", "Skills"]) {
      expect(filterSettingsSections(sections, query, t)).toEqual(sections);
    }
    const general = [{ rows: [{ id: "SettingsOrganization", label: "General" }] }];
    for (const query of ["语言", "中文", "简体中文", "英语", "language", "locale", "English"]) {
      expect(filterSettingsSections(general, query, t)).toEqual(general);
    }
  });

  it("finds project settings by both translated and fork-specific keywords", () => {
    const sections = [{ rows: [{ id: "SettingsProjectOverview", label: "Project overview" }] }];
    const resolve = ((term: string) => {
      const source = mSource(term);
      return source === "checkouts" ? "检出目录" : source;
    }) as MessageResolver;
    for (const query of ["检出目录", "checkouts", "export"]) {
      expect(filterSettingsSections(sections, query, (message) => message, resolve)).toEqual(
        sections,
      );
    }
  });

  it("finds Maintenance by Meituan keywords even when the Meituan row is hidden", () => {
    const sections = [{ rows: [{ id: "SettingsEnvironmentMaintenance", label: "Maintenance" }] }];
    const t = translateUi.bind(null, "zh-CN");
    for (const query of ["meituan", "美团", "daxiang", "大象"]) {
      expect(filterSettingsSections(sections, query, t)).toEqual(sections);
    }
  });
});
