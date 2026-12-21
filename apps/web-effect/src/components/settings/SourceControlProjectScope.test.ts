import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t3tools/contracts";

import {
  clearProjectOverridesPatch,
  hasProjectOverride,
  scopedSourceControl,
  UNREACHABLE_SOURCE_CONTROL_SETTINGS,
} from "./SourceControlProjectScope.ts";
import { serverConfig } from "../../services/ServerConfig.test-fixtures.ts";
import { projectSourceControlSettings } from "../../services/settings/AgentsSourceControlApi.ts";

const projectId = ProjectId.make("project-fake");
const settings = {
  ...UNREACHABLE_SOURCE_CONTROL_SETTINGS,
  inheritance: {
    ...UNREACHABLE_SOURCE_CONTROL_SETTINGS.inheritance,
    projectSettingsOverrides: {
      [projectId]: {
        sourceControlWritingStyle: {
          mode: "custom" as const,
          customInstructions: "Keep it short.",
          followChangeRequestTemplates: false,
        },
      },
    },
  },
};
const inherited = DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle;

it("resets one writing style row and keeps the project's choice on the other", () => {
  expect(clearProjectOverridesPatch(settings, [projectId], "followChangeRequestTemplates")).toEqual(
    {
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Keep it short.",
            followChangeRequestTemplates: inherited.followChangeRequestTemplates,
          },
        },
      },
    },
  );
  expect(clearProjectOverridesPatch(settings, [projectId], "sourceControlWritingStyle")).toEqual({
    projectSettingsOverrides: {
      [projectId]: {
        sourceControlWritingStyle: {
          mode: inherited.mode,
          customInstructions: inherited.customInstructions,
          followChangeRequestTemplates: false,
        },
      },
    },
  });
});

it("drops the override once the reset leaves nothing different", () => {
  const onlyTemplates = {
    ...settings,
    inheritance: {
      ...settings.inheritance,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: { ...inherited, followChangeRequestTemplates: false },
        },
      },
    },
  };
  expect(hasProjectOverride(onlyTemplates, [projectId], "sourceControlWritingStyle")).toBe(false);
  expect(hasProjectOverride(onlyTemplates, [projectId], "followChangeRequestTemplates")).toBe(true);
  expect(
    clearProjectOverridesPatch(onlyTemplates, [projectId], "followChangeRequestTemplates"),
  ).toEqual({ projectSettingsOverrides: { [projectId]: {} } });
});

it("shows the environment's writer and review guide models over a project's disabled one, as apps/web", () => {
  const codex = { instanceId: "codex", model: "gpt-5.6-mini" };
  const claude = { instanceId: "claudeAgent", model: "opus" };
  const loaded = projectSourceControlSettings(
    serverConfig({
      settings: {
        sourceControlWriterModelSelection: codex,
        reviewGuideModelSelection: codex,
        providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: false } },
        projectSettingsOverrides: {
          [projectId]: {
            sourceControlWriterModelSelection: claude,
            reviewGuideModelSelection: claude,
          },
        },
      },
    }),
  );
  const scoped = scopedSourceControl(loaded, [projectId]);
  expect(scoped.writerModel).toEqual(codex);
  expect(scoped.reviewGuideModel).toEqual(codex);
});
