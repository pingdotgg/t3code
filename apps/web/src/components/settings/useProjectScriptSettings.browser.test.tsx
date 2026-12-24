import { act, render } from "../../../test/render";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));
const mocked = vi.hoisted(() => ({
  /** What the environment has; this window's copy is `copy`, which no push updates. */
  stored: null as ServerSettings | null,
  copy: null as ServerSettings | null,
  projects: [] as readonly {
    environmentId: EnvironmentId;
    id: ProjectId;
    scripts: readonly ProjectScript[];
  }[],
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: ((id: EnvironmentId) => ({
    environmentId: id,
    label: "Remote",
    connection: { phase: "connected" },
    serverConfig: { settings: mocked.copy },
  })) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => mocked.projects as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: {
        label: "update settings",
        run: (_registry: unknown, request: { input: { patch: ServerSettingsPatch } }) =>
          Effect.sync(() => {
            commands.updateSettings(request);
            return (mocked.stored = applyServerSettingsPatch(mocked.stored!, request.input.patch));
          }),
      },
      upsertKeybinding: "upsertKeybinding",
      removeKeybinding: "removeKeybinding",
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: keyof typeof commands) => commands[command]) as never,
}));

import { saveEnvironmentSettings } from "../../state/settingsWriter";
import { useProjectScriptSettings } from "./useProjectScriptSettings";

const environmentId = EnvironmentId.make("remote");
const lint: ProjectScript = {
  id: "lint",
  name: "Lint",
  command: "vp lint",
  icon: "lint",
  runOnWorktreeCreate: false,
};
const lintBinding: ResolvedKeybindingsConfig = [
  {
    command: "script.lint.run",
    shortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    },
  },
];
const input: NewProjectScriptInput = {
  name: lint.name,
  command: lint.command,
  icon: lint.icon,
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  previewUrl: null,
  autoOpenPreview: false,
};

type ProjectScriptSettings = ReturnType<typeof useProjectScriptSettings>;

function Probe(props: {
  targets: Parameters<typeof useProjectScriptSettings>[0];
  onResult: (settings: ProjectScriptSettings) => void;
}) {
  props.onResult(useProjectScriptSettings(props.targets));
  return null;
}

async function renderSettings(
  keybindings: ResolvedKeybindingsConfig,
  scope: "project" | "environment" = "project",
  scripts: readonly ProjectScript[] = [lint],
) {
  let settings: ProjectScriptSettings | undefined;
  const snapshot = serve({
    ...DEFAULT_SERVER_SETTINGS,
    defaultProjectScripts: scope === "environment" ? scripts : [],
  });
  const screen = await render(
    <Probe
      targets={[
        {
          environmentId,
          settings: snapshot,
          keybindings,
          ...(scope === "project" ? { project: { id: ProjectId.make("project"), scripts } } : {}),
        },
      ]}
      onResult={(next) => (settings = next)}
    />,
  );
  return {
    ...screen,
    get settings() {
      return settings!;
    },
  };
}

async function submitInAct(
  submit: ProjectScriptSettings["submit"],
  changes: Partial<NewProjectScriptInput>,
) {
  let result: Awaited<ReturnType<typeof submit>> | undefined;
  await act(async () => {
    result = await submit(lint.id, { ...input, ...changes });
  });
  return result!;
}
function serve(settings: ServerSettings) {
  mocked.stored = settings;
  mocked.copy = settings;
  return settings;
}
function setup() {
  vi.clearAllMocks();
  mocked.projects = [];
  for (const command of Object.values(commands))
    command.mockResolvedValue(AsyncResult.success(undefined));
}

describe("useProjectScriptSettings", () => {
  it.each(["project", "environment"] as const)(
    "preserves the shortcut for %s action name and command edits",
    async (scope) => {
      setup();
      await using screen = await renderSettings(lintBinding, scope);
      const { submit } = screen.settings;
      const changes = { name: "Lint and fix", command: "vp lint --fix" };

      const result = await submitInAct(submit, changes);

      expect(result._tag).toBe("Success");
      const scripts = [expect.objectContaining({ id: lint.id, ...changes })];
      expect(commands.updateSettings).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          patch:
            scope === "project"
              ? { projectSettingsOverrides: { project: { defaultProjectScripts: scripts } } }
              : { defaultProjectScripts: scripts },
        },
      });
      expect(commands.removeKeybinding).not.toHaveBeenCalled();
      expect(commands.upsertKeybinding).not.toHaveBeenCalled();
    },
  );

  it("keeps a project setting saved while the action was on its way", async () => {
    setup();
    await using screen = await renderSettings([]);
    const project = ProjectId.make("project");
    const autoPull = saveEnvironmentSettings(
      environmentId,
      (latest) => ({
        projectSettingsOverrides: {
          [project]: { ...latest.projectSettingsOverrides[project], defaultAutoPull: true },
        },
      }),
      mSource,
    );
    await submitInAct(screen.settings.submit, { command: "vp lint --fix" });
    await autoPull;

    expect(mocked.stored?.projectSettingsOverrides[project]).toEqual({
      defaultAutoPull: true,
      defaultProjectScripts: [expect.objectContaining({ command: "vp lint --fix" })],
    });
  });

  it.each(["delete", "reset"] as const)(
    "removes the shortcut once when %s clears the action from every checkout",
    async (change) => {
      setup();
      const checkouts = [ProjectId.make("checkout-a"), ProjectId.make("checkout-b")];
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: Object.fromEntries(
          checkouts.map((id) => [id, { defaultProjectScripts: [lint] }]),
        ),
      };
      serve(settings);
      let hook: ProjectScriptSettings | undefined;
      await using _screen = await render(
        <Probe
          targets={checkouts.map((id) => ({
            environmentId,
            settings,
            keybindings: lintBinding,
            project: { id, scripts: [] },
          }))}
          onResult={(next) => (hook = next)}
        />,
      );

      await act(async () => {
        await (change === "delete"
          ? hook!.persist((current) => current.filter(({ id }) => id !== lint.id), lint.id, null)
          : hook!.persist(() => null));
      });

      expect(commands.updateSettings).toHaveBeenCalledTimes(2);
      expect(commands.removeKeybinding).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: expect.objectContaining({ command: "script.lint.run" }),
      });
    },
  );

  it.each([
    { name: "a folded project's stale scripts", folded: true, removesShortcut: true },
    { name: "an unfolded legacy project's scripts", folded: false, removesShortcut: false },
  ])(
    "deleting a default action checks $name for its shortcut",
    async ({ folded, removesShortcut }) => {
      setup();
      const otherProjectId = ProjectId.make("other");
      mocked.projects = [{ environmentId, id: otherProjectId, scripts: [lint] }];
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultProjectScripts: [lint],
        projectSettingsFolded: folded,
      };
      serve(settings);
      let hook: ProjectScriptSettings | undefined;
      await using _screen = await render(
        <Probe
          targets={[{ environmentId, settings, keybindings: lintBinding }]}
          onResult={(next) => (hook = next)}
        />,
      );

      await act(async () => {
        await hook!.persist((current) => current.filter(({ id }) => id !== lint.id), lint.id, null);
      });

      expect(commands.updateSettings).toHaveBeenCalledTimes(1);
      if (removesShortcut) {
        expect(commands.removeKeybinding).toHaveBeenCalledExactlyOnceWith({
          environmentId,
          input: expect.objectContaining({ command: "script.lint.run" }),
        });
      } else {
        expect(commands.removeKeybinding).not.toHaveBeenCalled();
      }
    },
  );
});
