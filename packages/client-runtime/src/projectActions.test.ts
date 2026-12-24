import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { type ProjectActionCommands, writeProjectActions } from "./projectActions.ts";

const environmentId = EnvironmentId.make("env");
const test: ProjectScript = {
  id: "test",
  name: "Test",
  command: "bun test",
  icon: "test",
  runOnWorktreeCreate: false,
};
const keybindings: ResolvedKeybindingsConfig = [
  {
    command: "script.test.run",
    shortcut: {
      key: "t",
      modKey: true,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    },
  },
];

it("removes a deleted action's shortcut only once no other project has the action", async () => {
  const project = (id: string) => ({ environmentId, id: ProjectId.make(id), scripts: [] });
  const [app, site] = [project("app"), project("site")];
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsFolded: true,
    projectSettingsOverrides: {
      [app.id]: { defaultProjectScripts: [test] },
      [site.id]: { defaultProjectScripts: [test] },
    },
  };
  const removed: string[] = [];
  const commands: ProjectActionCommands = {
    updateSettings: async (_, patch) => {
      settings = {
        ...settings,
        projectSettingsOverrides: {
          ...settings.projectSettingsOverrides,
          ...(patch.projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success(settings);
    },
    upsertKeybinding: async () => AsyncResult.success(undefined),
    removeKeybinding: async (_, rule) => {
      removed.push(rule.command);
      return AsyncResult.success(undefined);
    },
  };
  const deleteFrom = (target: typeof app) =>
    writeProjectActions({
      targets: [{ environmentId, settings, keybindings, project: target }],
      projects: [app, site],
      commands,
      transform: (current) => current.filter((script) => script.id !== test.id),
      scriptId: test.id,
      keybinding: null,
    });

  await deleteFrom(app);
  expect(removed).toEqual([]);
  await deleteFrom(site);
  expect(removed).toEqual(["script.test.run"]);
});
