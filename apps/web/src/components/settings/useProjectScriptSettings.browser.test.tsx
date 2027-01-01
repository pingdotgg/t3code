import { act, render } from "../../../test/render";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));
const mocked = vi.hoisted(() => ({
  projects: [] as readonly {
    environmentId: EnvironmentId;
    id: ProjectId;
    scripts: readonly ProjectScript[];
  }[],
  settings: null as ServerSettings | null,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: (() =>
    mocked.settings && { serverConfig: { settings: mocked.settings } }) as never,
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
      updateSettings: "updateSettings",
      upsertKeybinding: "upsertKeybinding",
      removeKeybinding: "removeKeybinding",
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: keyof typeof commands) => commands[command]) as never,
}));

import { useProjectScriptEditing } from "../chat/useProjectScriptEditing";
import { createScopedSettingsWriter, planProjectProviderEnabled } from "./scopedSettings";
import { queueSettingsSave } from "./settingsSaveQueue";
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

function ChatProbe(props: {
  settings: ServerSettings;
  projectId: ProjectId;
  onResult: (editing: ReturnType<typeof useProjectScriptEditing>) => void;
}) {
  const project = { environmentId, id: props.projectId, workspaceRoot: "/repo", scripts: [] };
  props.onResult(
    useProjectScriptEditing({
      environmentId,
      project: project as never,
      settings: props.settings as never,
    }),
  );
  return null;
}

async function renderSettings(
  keybindings: ResolvedKeybindingsConfig,
  scope: "project" | "environment" = "project",
  scripts: readonly ProjectScript[] = [lint],
) {
  let settings: ProjectScriptSettings | undefined;
  const screen = await render(
    <Probe
      targets={[
        {
          environmentId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultProjectScripts: scope === "environment" ? scripts : [],
          },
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
function setup() {
  vi.clearAllMocks();
  mocked.projects = [];
  mocked.settings = null;
  for (const command of Object.values(commands))
    command.mockResolvedValue(AsyncResult.success(undefined));
}

describe("useProjectScriptSettings", () => {
  // regression: #70674 a provider switch dropped an action saved before the config push arrived
  it.each(["settings", "chat"] as const)(
    "keeps an action just saved from %s when a provider is switched",
    async (editor) => {
      setup();
      const projectId = ProjectId.make(`switched-${editor}`);
      const codex = ProviderInstanceId.make("codex");
      // No config push arrives, so this client's copy never changes.
      const settings = (mocked.settings = { ...DEFAULT_SERVER_SETTINGS });
      let saved: ServerSettings = settings;
      const persist = async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
        AsyncResult.success((saved = applyServerSettingsPatch(saved, input.patch)));
      commands.updateSettings.mockImplementation(persist);
      let save: (() => Promise<unknown>) | undefined;
      await using _screen = await render(
        editor === "settings" ? (
          <Probe
            targets={[
              { environmentId, settings, keybindings: [], project: { id: projectId, scripts: [] } },
            ]}
            onResult={(hook) => (save = () => hook.submit(null, input))}
          />
        ) : (
          <ChatProbe
            settings={settings}
            projectId={projectId}
            onResult={(hook) => (save = () => hook.saveProjectScript(input))}
          />
        ),
      );

      await act(async () => {
        await save!();
      });
      await createScopedSettingsWriter(queueSettingsSave)(
        [
          {
            environmentId,
            label: "Remote",
            connection: { phase: "connected" },
            serverConfig: { settings },
          },
        ],
        (current) =>
          planProjectProviderEnabled([{ environmentId, projectId }], current, codex, false),
        persist,
        vi.fn(),
      );

      expect(saved.projectSettingsOverrides[projectId]).toEqual({
        defaultProjectScripts: [expect.objectContaining({ name: lint.name })],
        providerInstances: { [codex]: { enabled: false } },
      });
    },
  );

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
      let saved: ServerSettings = settings;
      commands.updateSettings.mockImplementation(
        async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
          AsyncResult.success((saved = applyServerSettingsPatch(saved, input.patch))),
      );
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
      let saved: ServerSettings = settings;
      commands.updateSettings.mockImplementation(
        async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
          AsyncResult.success((saved = applyServerSettingsPatch(saved, input.patch))),
      );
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
