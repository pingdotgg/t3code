import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";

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

it("labels agent feedback modes as the Labs picker does", () => {
  const { layers } = settingInheritance({
    key: "agentFeedback",
    settings: { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "on-request" } },
    members: [],
    environmentLabel: "Laptop",
    projectLabel: () => null,
    m: messagesFor(undefined),
  });
  expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
    ["environment", "When I ask", true],
    ["built-in", "Off", false],
  ]);
});
