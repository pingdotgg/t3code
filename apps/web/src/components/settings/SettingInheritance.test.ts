import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("worktree cleanup inheritance", () => {
  it("distinguishes project and environment worktree cleanup policies", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeCleanup: {
        mode: "custom" as const,
        rules: DEFAULT_SERVER_SETTINGS.storageCleanup,
      },
      projectSettingsOverrides: {
        [projectId]: { worktreeCleanup: { mode: "off" as const } },
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "worktreeCleanup",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["project", "Off", true],
      ["environment", "Custom", false],
      ["built-in", "Not set", false],
    ]);
  });
});

describe("settingInheritanceLayers", () => {
  it("identifies the background activity profile supplied by each layer", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "performance" as const,
        overrides: {},
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "backgroundActivity",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Performance", true],
      ["built-in", "Balanced", false],
    ]);
  });

  it("shows the checkout's t3.json as a layer for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromFile = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file),
      },
      DEFAULT_SERVER_SETTINGS,
      "defaultThreadEnvMode",
    );
    expect(fromFile.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["Project", "Inherits", false],
      ["Laptop", "Inherits", false],
      ["t3.json", "New worktree", true],
      ["Default", "Current checkout", false],
    ]);
    const settings = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" as const };
    const fromEnvironment = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId, null, file),
      },
      settings,
      "defaultThreadEnvMode",
    );
    expect(fromEnvironment.map((layer) => [layer.value, layer.effective])).toEqual([
      ["Inherits", false],
      ["Current checkout", true],
      ["Inherits", false],
      ["Current checkout", false],
    ]);
  });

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
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });
});
