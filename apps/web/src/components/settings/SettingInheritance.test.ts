import { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import { resolveProjectSettings } from "@t2code/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { settingInheritanceLayers } from "./SettingInheritance";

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

  it("shows the pull request templates value, not the writing mode, on the templates row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
        followChangeRequestTemplates: false,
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
      "sourceControlWritingStyle",
      undefined,
      "followChangeRequestTemplates",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Off", true],
      ["built-in", "On", false],
    ]);
    const modeOnly = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...settings.sourceControlWritingStyle,
        followChangeRequestTemplates: true,
      },
    };
    expect(
      isEnvironmentSettingCustomized(
        modeOnly,
        "sourceControlWritingStyle",
        "followChangeRequestTemplates",
      ),
    ).toBe(false);
  });
  it("treats a project's pull request templates override as inherited on the writing row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
            followChangeRequestTemplates: false,
          },
        },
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
      "sourceControlWritingStyle",
      undefined,
      ["mode", "customInstructions"],
    );
    expect(layers.map((layer) => [layer.key, layer.effective])).toEqual([
      ["project", false],
      ["environment", false],
      ["built-in", true],
    ]);
  });
});

describe("settingInheritanceLayers agent feedback", () => {
  it("labels agent feedback modes for an explicit opt-out and the built-in default", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "off" as const } };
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
      ["environment", "Off", true],
      ["built-in", "When I ask", false],
    ]);
  });
});
