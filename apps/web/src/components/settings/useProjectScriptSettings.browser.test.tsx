import { act, render } from "../../../test/render";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { parseKeybindingWhenExpression } from "@t3tools/shared/keybindings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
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
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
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
  const screen = await render(
    <Probe
      targets={[
        {
          environmentId,
          label: "Local checkout",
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
  for (const command of Object.values(commands))
    command.mockResolvedValue(AsyncResult.success(undefined));
  commands.updateSettings.mockImplementation(
    async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
      AsyncResult.success(applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, input.patch)),
  );
}

describe("useProjectScriptSettings", () => {
  it("retries unfinished shortcut removals after settings refresh and the hook remounts", async () => {
    setup();
    const projectId = ProjectId.make("project");
    const secondScript = { ...lint, id: "test", name: "Test" };
    const secondBinding = {
      command: "script.test.run" as const,
      shortcut: { ...lintBinding[0]!.shortcut, key: "t" },
    };
    const target = {
      environmentId,
      label: "Local checkout",
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [lint, secondScript] } },
      },
      project: { id: projectId, scripts: [] },
      keybindings: [...lintBinding, secondBinding],
    };
    commands.removeKeybinding.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Shortcut removal failed"))),
    );
    let settings: ProjectScriptSettings | undefined;
    const onResult = (next: ProjectScriptSettings) => (settings = next);
    await using screen = await render(<Probe targets={[target]} onResult={onResult} />);
    await act(async () => {
      expect((await settings!.persist(() => []))._tag).toBe("Failure");
    });
    expect(commands.removeKeybinding).toHaveBeenCalledOnce();

    await screen.rerender(null);
    await screen.rerender(
      <Probe
        targets={[
          {
            ...target,
            settings: {
              ...target.settings,
              projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [] } },
            },
          },
        ]}
        onResult={onResult}
      />,
    );
    await act(async () => {
      expect((await settings!.persist(() => []))._tag).toBe("Success");
    });
    expect(commands.removeKeybinding).toHaveBeenCalledTimes(3);
    expect(commands.removeKeybinding.mock.calls.map(([request]) => request.input.command)).toEqual([
      "script.lint.run",
      "script.lint.run",
      "script.test.run",
    ]);
  });

  it("removes every shortcut of a removed action, including conditional ones", async () => {
    setup();
    const shortcut = lintBinding[0]!.shortcut;
    await using screen = await renderSettings([
      ...lintBinding,
      { command: "script.lint.run", shortcut: { ...shortcut, key: "l" } },
      {
        command: "script.lint.run",
        shortcut: { ...shortcut, key: "j" },
        whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
      },
    ]);
    await act(async () => {
      expect((await screen.settings.persist(() => []))._tag).toBe("Success");
    });
    expect(commands.removeKeybinding.mock.calls.map(([request]) => request.input)).toEqual([
      { command: "script.lint.run", key: "mod+shift+k" },
      { command: "script.lint.run", key: "mod+shift+l" },
      { command: "script.lint.run", key: "mod+shift+j", when: "!terminalFocus" },
    ]);
  });

  it("keeps a long condition within the removal limit and groups it as stored", async () => {
    setup();
    // Both fit the 256-character limit as stored; spacing them out would not for the first.
    const conditions = [
      Array(15).fill("!terminalFocus").join("&&"),
      "a&&(b&&c)||!(d||e)&&!!f||(g||h)",
    ].map((source) => parseKeybindingWhenExpression(source)!);
    await using screen = await renderSettings(
      conditions.map((whenAst) => ({ ...lintBinding[0]!, whenAst })),
    );
    await act(async () => {
      expect((await screen.settings.persist(() => []))._tag).toBe("Success");
    });
    const sent: string[] = commands.removeKeybinding.mock.calls.map(
      ([request]) => request.input.when,
    );
    expect(sent.every((when) => when.length <= 256)).toBe(true);
    expect(sent.map((when) => parseKeybindingWhenExpression(when))).toEqual(conditions);
  });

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
            label: id,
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
          targets={[{ environmentId, label: "Local checkout", settings, keybindings: lintBinding }]}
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
