import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  compactKeybindingsForWire,
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import * as atomCommands from "../../state/use-atom-command";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId))) as never,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: vi.fn(() => vi.fn()) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environment = {
      environmentId: "env",
      label: "Build workstation",
      serverConfig: {
        keybindings: compactKeybindingsForWire([
          ...DEFAULT_RESOLVED_KEYBINDINGS.filter(
            (rule) => rule.command !== "composer.sendBackground",
          ),
          ...compileResolvedKeybindingsConfig([
            { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
          ]),
        ]),
        keybindingsConfigPath: null,
        availableEditors: [],
      },
    };
    return {
      scope: { kind: "environment" },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [],
      target: null,
    };
  }) as never,
}));
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

it("unassigns a default shortcut and restores its condition when one is assigned again", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
      await screen.getByRole("menuitem", { name: "Unassign" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: {
          command: "sidebar.toggle",
          key: "mod+b",
          when: "false",
          replace: { command: "sidebar.toggle", key: "mod+b" },
        },
      });

      const unassigned = screen.getByRole("button", {
        name: "Edit shortcut for Composer: Start in Background: Unassigned",
      });
      const save = screen.getByRole("button", { name: "Save" });
      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await expect.element(save).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(save).not.toBeInTheDocument();

      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await save.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: expect.objectContaining({
          command: "composer.sendBackground",
          when: "composerFocus && draftThreadRoute",
          replace: { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        }),
      });
    },
  );
});

it("re-enables Save when a When editor closes on an expression it could not parse", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const whenTrigger = screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" });
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await whenTrigger.click();
  await userEvent.type(expression, "terminalFocus");
  await userEvent.type(expression, " &&");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await userEvent.keyboard("{Escape}");
  await whenTrigger.click();

  await expect.element(expression).toHaveValue("terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("expands compacted when aliases in the visual editor so individual conditions can be removed and saved", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(
        <RegistryProvider>
          <KeybindingsSettingsPanel />
        </RegistryProvider>,
      );

      const whenTrigger = screen.getByRole("button", {
        name: "Edit when clause for Right Panel: Jump to Tab 1",
      });
      await expect
        .element(whenTrigger)
        .toHaveTextContent("rightPanelFocus && !terminalFocus && !modelPickerOpen && isDesktop");
      await whenTrigger.click();

      const expression = screen.getByRole("textbox", { name: "When expression" });
      await expect
        .element(expression)
        .toHaveValue("rightPanelFocus && !terminalFocus && !modelPickerOpen && isDesktop");

      const removeButtons = screen.getByRole("button", { name: "Remove condition" });
      await expect.element(removeButtons.nth(3)).toBeVisible();
      await removeButtons.nth(3).click();
      await expect
        .element(expression)
        .toHaveValue("rightPanelFocus && !terminalFocus && !modelPickerOpen");

      await userEvent.keyboard("{Escape}");
      await screen.getByRole("button", { name: "Save" }).click();

      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: {
          command: "rightPanel.jump.1",
          key: "mod+1",
          when: "rightPanelFocus && !terminalFocus && !modelPickerOpen",
          replace: {
            command: "rightPanel.jump.1",
            key: "mod+1",
            when: "rightPanelFocus && !terminalFocus && !modelPickerOpen && isDesktop",
          },
        },
      });
    },
  );
});
