import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  createProjectActionStore,
  importProjectAction,
  missingProjectActions,
  type ProjectActionCommands,
  writeProjectActions,
} from "./projectActions.ts";
import type { EnvironmentProject } from "./state/models.ts";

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
    save: async (_, patchFor) => {
      const previous = settings;
      const patch = patchFor(previous);
      settings = {
        ...settings,
        projectSettingsOverrides: {
          ...settings.projectSettingsOverrides,
          ...(patch.projectSettingsOverrides as ServerSettings["projectSettingsOverrides"]),
        },
      };
      return AsyncResult.success({ settings, previous });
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

it("finishes an import that reached one checkout, before the server's push of it arrives", async () => {
  const checkout = (id: string) =>
    ({ environmentId, id: ProjectId.make(id), scripts: [] }) as unknown as EnvironmentProject;
  const [first, second] = [checkout("first"), checkout("second")];
  // The config the client shows stays stale throughout.
  const stale: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsFolded: true,
    projectSettingsOverrides: {},
  };
  let saved = stale;
  let failing: string | null = second.id;
  const store = createProjectActionStore({
    registry: AtomRegistry.make(),
    serverConfigsAtom: Atom.make(new Map([[environmentId, { settings: stale, keybindings: [] }]])),
    projectsAtom: Atom.make([first, second]),
    commands: {
      save: async (_, patchFor) => {
        const previous = saved;
        const patch = patchFor(previous);
        const overrides =
          patch.projectSettingsOverrides as ServerSettings["projectSettingsOverrides"];
        if (failing !== null && failing in overrides) return AsyncResult.fail("offline");
        saved = {
          ...saved,
          projectSettingsOverrides: { ...saved.projectSettingsOverrides, ...overrides },
        };
        return AsyncResult.success({ settings: saved, previous });
      },
      upsertKeybinding: async () => AsyncResult.success(undefined),
      removeKeybinding: async () => AsyncResult.success(undefined),
    },
  });
  const file = { name: "Test", command: "bun test" };
  const members = [first, second];
  const runImport = () =>
    store.save(members, (context) => {
      expect(missingProjectActions([file], context.targets)).toEqual([file]);
      return importProjectAction({ ...context, file });
    });

  expect((await runImport())?._tag).toBe("Failure");
  failing = null;
  expect((await runImport())?._tag).toBe("Success");
  expect(
    members.map(({ id }) =>
      saved.projectSettingsOverrides[id]?.defaultProjectScripts?.map((script) => script.id),
    ),
  ).toEqual([["test"], ["test"]]);
});
