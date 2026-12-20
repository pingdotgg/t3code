import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t3tools/contracts";

import { messagesFor } from "../../i18n/messages.ts";
import { settingInheritance } from "./DataSettingInheritance.ts";

it("labels idle compaction modes and resolves the default layer", () => {
  const cases = [
    [
      { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
      [
        ["environment", "Inherits", false],
        ["built-in", "When you return", true],
      ],
    ],
    [
      { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
      [
        ["environment", "Before the cache expires (beta)", true],
        ["built-in", "When you return", false],
      ],
    ],
    [
      { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
      [
        ["environment", "Never", true],
        ["built-in", "When you return", false],
      ],
    ],
    [
      { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
      [
        ["environment", "Before the cache expires (beta)", true],
        ["built-in", "When you return", false],
      ],
    ],
  ] as const;

  for (const [settings, expected] of cases) {
    const { layers } = settingInheritance({
      key: "idleCompaction",
      settings,
      members: [],
      environmentLabel: "Laptop",
      projectLabel: () => null,
      m: messagesFor(undefined),
    });
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
  }
});

it("labels agent feedback modes for an explicit opt-out and the built-in default", () => {
  const { layers } = settingInheritance({
    key: "agentFeedback",
    settings: { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "off" } },
    members: [],
    environmentLabel: "Laptop",
    projectLabel: () => null,
    m: messagesFor(undefined),
  });
  expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
    ["environment", "Off", true],
    ["built-in", "When I ask", false],
  ]);
});

it("shows the pull request templates row's own field, and ignores overrides of other fields", () => {
  const projectId = ProjectId.make("project-fake");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: {
      [projectId]: {
        sourceControlWritingStyle: {
          ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
          mode: "custom" as const,
          customInstructions: "Keep it short.",
        },
      },
    },
  };
  const templates = settingInheritance({
    key: "sourceControlWritingStyle",
    settings,
    members: [projectId],
    environmentLabel: "Laptop",
    projectLabel: () => "Fake",
    field: "followChangeRequestTemplates",
    m: messagesFor(undefined),
  });
  expect(templates.layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
    ["project", "Inherits", false],
    ["environment", "Inherits", false],
    ["built-in", "On", true],
  ]);
  const writing = settingInheritance({
    key: "sourceControlWritingStyle",
    settings,
    members: [],
    environmentLabel: "Laptop",
    projectLabel: () => "Fake",
    field: ["mode", "customInstructions"],
    m: messagesFor(undefined),
  });
  expect(writing.overriding).toEqual([{ label: "Fake", value: "Custom instructions" }]);
});
