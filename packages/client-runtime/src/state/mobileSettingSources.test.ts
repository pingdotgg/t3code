import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  clearSettingsInProjects,
  mobileSettingSources,
  resetSettingsWrites,
  restoreDefaults,
  type SourcesTarget,
  withProjectFiles,
} from "./mobileSettingSources.ts";
import type { ProjectGroup } from "./projectGrouping.ts";

const mac = EnvironmentId.make("mac");
const linux = EnvironmentId.make("linux");
const app = ProjectId.make("app");
const target = (
  environmentId: EnvironmentId,
  settings: ServerSettings,
  projectId: ProjectId | null = null,
): SourcesTarget => ({
  environment: { environmentId, label: environmentId, serverConfig: { settings } },
  projectId,
  ...resolveProjectSettings(settings, projectId),
});
const groups = [
  {
    label: "App",
    members: [{ project: { environmentId: mac, id: app, workspaceRoot: "/code/app" } }],
  },
] as unknown as ReadonlyArray<ProjectGroup>;
const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  responseStreamingMode: "turn",
  projectSettingsOverrides: {
    [app]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
    [ProjectId.make("deleted")]: { responseStreamingMode: "paragraph" },
  },
};
const streaming = (targets: ReadonlyArray<SourcesTarget>) =>
  mobileSettingSources("threads", targets, targets[0]!.projectId !== null, groups, mSource).find(
    ({ key }) => key === "responseStreamingMode",
  )!;

it("lists the projects with their own value, and drops one without touching the rest", () => {
  const source = streaming([target(mac, settings)]);
  expect(source.note).toMatch(/ · 1 project differs$/);
  expect(source.projects).toMatchObject([{ projectId: app, label: "App", place: null }]);

  const [write] = clearSettingsInProjects([target(mac, settings).environment], source.projects, [
    source.key,
  ]);
  const cleared = applyServerSettingsPatch(settings, write!.patch);
  expect(cleared.projectSettingsOverrides[app]).toEqual({ defaultAutoPull: true });
  expect(streaming([target(mac, cleared)]).projects).toEqual([]);
});

it("resets a project to its environment, and an environment to the default", () => {
  const project = target(mac, settings, app);
  expect(streaming([project])).toMatchObject({ note: "This project", resettable: true });
  const followed = applyServerSettingsPatch(
    settings,
    resetSettingsWrites([project], ["responseStreamingMode"])[0]!.patch,
  );
  expect(streaming([target(mac, followed, app)])).toMatchObject({ resettable: false });

  const customized = {
    ...DEFAULT_SERVER_SETTINGS,
    promptSuggestionsEnabled: !DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled,
  };
  expect(
    resetSettingsWrites(
      [target(mac, customized), target(linux, DEFAULT_SERVER_SETTINGS)],
      ["promptSuggestionsEnabled"],
    ),
  ).toEqual([
    {
      environmentId: mac,
      patch: { promptSuggestionsEnabled: DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled },
    },
  ]);
});

it("shows each place when they disagree, and what a repository's t3.json sets", () => {
  const other = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" as const };
  const [mixed] = mobileSettingSources(
    "threads",
    [target(mac, DEFAULT_SERVER_SETTINGS), target(linux, other)],
    false,
    [],
    mSource,
  );
  expect(mixed).toMatchObject({ value: null, layers: null });
  expect(mixed!.places.map(({ label, note }) => [label, note])).toEqual([
    ["mac", "Default"],
    ["linux", "linux"],
  ]);

  const [fromFile] = mobileSettingSources(
    "threads",
    withProjectFiles(
      [target(mac, DEFAULT_SERVER_SETTINGS, app)],
      new Map([["mac:app", { defaultThreadEnvMode: "worktree" }]]),
    ),
    true,
    groups,
    mSource,
  );
  expect(fromFile).toMatchObject({ value: "New worktree", note: "t3.json", resettable: false });
});

it("restores a page's defaults without the managed settings or the projects' values", () => {
  const customized: ServerSettings = {
    ...settings,
    enableAgentBrowserAccess: !DEFAULT_SERVER_SETTINGS.enableAgentBrowserAccess,
    promptSuggestionsEnabled: !DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled,
  };
  const managed = target(mac, customized);
  const targets = [
    {
      ...managed,
      environment: {
        ...managed.environment,
        serverConfig: {
          settings: customized,
          managedPolicy: {
            organization: "Example Corp",
            lockedSettings: ["promptSuggestionsEnabled"],
          } as ManagedPolicySummary,
        },
      },
    },
  ];
  const unchanged = target(linux, DEFAULT_SERVER_SETTINGS);
  const restore = restoreDefaults(
    mobileSettingSources("threads", [...targets, unchanged], false, groups, mSource),
    [...targets, unchanged],
    null,
    mSource,
  )!;
  const writes = restore.plan([...targets, unchanged]);
  expect(writes.map(({ environmentId }) => environmentId)).toEqual([mac]);
  const restored = applyServerSettingsPatch(customized, writes[0]!.patch);

  expect(restored.enableAgentBrowserAccess).toBe(DEFAULT_SERVER_SETTINGS.enableAgentBrowserAccess);
  expect(restored.promptSuggestionsEnabled).toBe(customized.promptSuggestionsEnabled);
  expect(restored.projectSettingsOverrides).toEqual(settings.projectSettingsOverrides);
  expect(restore.question.message).toMatch(/ on mac\. Projects keep their own values\.$/);
});

it("tells several checkouts of a project on one environment apart by their folder", () => {
  const second = ProjectId.make("second");
  const checkouts = [
    {
      label: "App",
      members: [
        { project: { environmentId: mac, id: app, workspaceRoot: "/code/app" } },
        { project: { environmentId: mac, id: second, workspaceRoot: "/code/app-next" } },
      ],
    },
  ] as unknown as ReadonlyArray<ProjectGroup>;
  const targets = [target(mac, settings, app), target(mac, settings, second)];
  const streamingOf = (selected: ReadonlyArray<SourcesTarget>, projectSelected: boolean) =>
    mobileSettingSources("threads", selected, projectSelected, checkouts, mSource).find(
      ({ key }) => key === "responseStreamingMode",
    )!;

  expect(streamingOf(targets, true).places.map(({ label }) => label)).toEqual([
    "mac · app",
    "mac · app-next",
  ]);
  expect(streamingOf([target(mac, settings)], false).projects).toMatchObject([
    { label: "App", place: "app" },
  ]);
});
