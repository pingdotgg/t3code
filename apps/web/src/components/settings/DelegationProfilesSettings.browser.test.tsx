import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type DelegationProfile,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render, type Screen } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { initializeI18n } from "../../i18n/initializeI18n";

const state = vi.hoisted(() => ({
  permitted: true,
  profiles: [] as readonly DelegationProfile[],
  providers: [] as readonly ServerProvider[],
  settings: null as typeof DEFAULT_UNIFIED_SETTINGS | null,
  update: vi.fn<(input: unknown) => Promise<{ _tag: "Success" | "Failure" }>>(),
  command: null as unknown,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings ?? DEFAULT_UNIFIED_SETTINGS) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const permissions = Atom.family((permitted: boolean) => Atom.make(permitted));
  const providers = Atom.family((value: readonly ServerProvider[]) => Atom.make(value));
  const command = {
    ...actual.serverEnvironment.updateSettings,
    permissionAtom: () => permissions(state.permitted),
  };
  state.command = command;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: command,
      providersValueAtom: (() => providers(state.providers)) as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === state.command ? state.update : async () => ({ _tag: "Success" })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: {
      environmentId: EnvironmentId.make("remote"),
      label: "Remote Mac",
      serverConfig: {
        settings: {
          delegationProfiles: state.profiles,
          subagentDelegationMode: (state.settings ?? DEFAULT_UNIFIED_SETTINGS)
            .subagentDelegationMode,
        },
        environment: { capabilities: {} },
      },
    },
  })) as never,
}));

import { DelegationProfilesSettings } from "./DelegationProfilesSettings";
import { NativeSubagentDefaultsSettings } from "./NativeSubagentDefaultsSettings";

function setup() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n();
  state.permitted = true;
  state.settings = null;
  state.update.mockReset().mockResolvedValue({ _tag: "Success" });
  state.providers = [
    {
      instanceId: ProviderInstanceId.make("replay"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Replay (dev)",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-30T00:00:00.000Z",
      models: [
        {
          slug: "test-model",
          name: "Test model",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                currentValue: "high",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High", isDefault: true },
                ],
              },
              {
                id: "serviceTier",
                label: "Speed",
                type: "select",
                currentValue: "default",
                options: [
                  { id: "default", label: "Standard", isDefault: true },
                  { id: "priority", label: "Fast" },
                ],
              },
              {
                id: "sessionMode",
                label: "Session mode",
                type: "select",
                role: "mode",
                currentValue: "bypass",
                options: [{ id: "bypass", label: "Bypass permissions" }],
              },
              { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
            ],
          },
        },
        { slug: "other-model", name: "Other model", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  state.profiles = [
    {
      id: "first",
      name: "First",
      modelSelection: {
        instanceId: ProviderInstanceId.make("replay"),
        model: "test-model",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "serviceTier", value: "priority" },
        ],
      },
    },
  ];
}

function Editor() {
  return (
    <RegistryProvider>
      <DelegationProfilesSettings />
    </RegistryProvider>
  );
}

function codexProvider(base: ServerProvider): ServerProvider {
  return {
    ...base,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Example Codex",
  };
}

async function expandNativeRow(screen: Screen, name: string) {
  const row = screen.getByRole("button", { name: new RegExp(name) });
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  return row;
}

it("keeps profiles visible and returns focus to the add icon after cancelling", async () => {
  setup();
  state.profiles = [...state.profiles, { ...state.profiles[0]!, id: "second", name: "Second" }];
  await using screen = await render(<Editor />);
  await expect
    .element(screen.getByRole("button", { name: "Agent profiles 2", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("First", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Second", { exact: true })).toBeVisible();
  const add = screen.getByRole("button", { name: "Add agent profile", exact: true });
  await add.click();
  const name = page.getByRole("textbox", { name: "Agent profile name" });
  await expect.element(name).toHaveFocus();
  await expect
    .element(
      page.getByRole("dialog").getByRole("button", { name: "Add agent profile", exact: true }),
    )
    .toBeDisabled();
  await userEvent.type(name, "Draft only");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(add).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();
});

it("edits through the shared model panel, preserves speed, and retains a failed draft", async () => {
  setup();
  await using screen = await render(<Editor />);
  await screen.getByRole("button", { name: "Actions for First" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Agent profile name" });
  await userEvent.clear(name);
  await userEvent.type(name, "  Updated  ");
  await page.getByRole("button", { name: /^Provider and model/ }).click();
  await expect
    .element(page.getByRole("radiogroup", { name: "Reasoning", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Session mode", { exact: true })).not.toBeInTheDocument();
  await page.getByRole("radio", { name: "Low", exact: true }).click();
  await expect
    .element(page.getByRole("radio", { name: "Fast", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  const pending = Promise.withResolvers<{ _tag: "Success" | "Failure" }>();
  state.update.mockReturnValueOnce(pending.promise);
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.element(name).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await act(async () => {
    pending.resolve({ _tag: "Failure" });
    await pending.promise;
  });
  await expect.element(name).toHaveValue("  Updated  ");
  await expect
    .element(page.getByRole("button", { name: "Save changes", exact: true }))
    .toBeEnabled();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: {
            id: "first",
            name: "Updated",
            modelSelection: {
              instanceId: "replay",
              model: "test-model",
              options: [
                { id: "reasoningEffort", value: "low" },
                { id: "serviceTier", value: "priority" },
              ],
            },
          },
        },
      },
    },
  });
  await page.getByRole("button", { name: "Use model defaults", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.update).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: {
            id: "first",
            name: "Updated",
            modelSelection: { instanceId: "replay", model: "test-model" },
          },
        },
      },
    },
  });
});

it("keeps a catalog model editable when hidden and removes unsupported saved options", async () => {
  setup();
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerModelPreferences: {
      [ProviderInstanceId.make("replay")]: { hiddenModels: ["test-model"], modelOrder: [] },
    },
  };
  const profile = state.profiles[0]!;
  state.profiles = [
    {
      ...profile,
      modelSelection: {
        ...profile.modelSelection!,
        options: [
          ...profile.modelSelection!.options!,
          { id: "sessionMode", value: "bypass" },
          { id: "fastMode", value: true },
        ],
      },
    },
  ];
  await using screen = await render(<Editor />);
  await screen.getByRole("button", { name: "Actions for First" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Agent profile name" });
  await userEvent.clear(name);
  await userEvent.type(name, "Renamed");
  await expect
    .element(
      page
        .getByRole("button", { name: /^Provider and model/ })
        .getByText("Test model", { exact: true }),
    )
    .toBeVisible();
  const save = page.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(save).toBeEnabled();
  await save.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: { ...profile, name: "Renamed" },
        },
      },
    },
  });
});

it("confirms deletion and disables editing for read-only access", async () => {
  setup();
  await using screen = await render(<Editor />);
  const actions = screen.getByRole("button", { name: "Actions for First" });
  await actions.click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(actions).toHaveFocus();
  await actions.click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: { patch: { updateDelegationProfile: { type: "remove", id: "first" } } },
  });
  state.permitted = false;
  await screen.rerender(<Editor key="read-only" />);
  await expect.element(screen.getByRole("button", { name: "Add agent profile" })).toBeDisabled();
  await expect.element(actions).toBeDisabled();
});

it("orders profile name first with initial focus, hides Use model defaults when only unsupported options exist, and allows non-read-only providers", async () => {
  setup();
  const nonReadOnlyProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("cursor"),
    driver: ProviderDriverKind.make("cursor"),
    displayName: "Cursor",
    supportsReadOnly: false,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models: [{ slug: "cursor-model", name: "Cursor model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  state.providers = [{ ...state.providers[0]!, supportsReadOnly: true }, nonReadOnlyProvider];
  state.profiles = [
    {
      id: "legacy-options",
      name: "Legacy options",
      modelSelection: {
        instanceId: ProviderInstanceId.make("replay"),
        model: "test-model",
        options: [
          { id: "sessionMode", value: "bypass" },
          { id: "fastMode", value: true },
        ],
      },
    },
    {
      id: "cursor-profile",
      name: "Cursor profile",
      modelSelection: {
        instanceId: ProviderInstanceId.make("cursor"),
        model: "cursor-model",
      },
    },
  ];
  await using screen = await render(<Editor />);

  // Dialog field order: Agent profile name -> Provider and model -> Subagent prompt, and all enabled providers are available.
  await screen.getByRole("button", { name: "Add agent profile", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const nameInput = dialog.getByRole("textbox", { name: "Agent profile name" });
  const modelButton = dialog.getByRole("button", { name: /^Provider and model/ });
  const promptInput = dialog.getByRole("textbox", { name: "Subagent prompt" });
  await expect.element(nameInput).toHaveFocus();
  const nameEl = nameInput.element();
  const modelEl = modelButton.element();
  const promptEl = promptInput.element();
  expect(nameEl.compareDocumentPosition(modelEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(modelEl.compareDocumentPosition(promptEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  await modelButton.click();
  await expect.element(modelButton).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByRole("option", { name: /Test model/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Cursor" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(modelButton).toHaveAttribute("aria-expanded", "false");
  await expect.element(modelButton).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  // "Use model defaults" is hidden when only unsupported saved options remain.
  await screen.getByRole("button", { name: "Actions for Legacy options" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Use model defaults", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  // Editing an MCP profile on a provider without supportsReadOnly stays saveable without an alert.
  await screen.getByRole("button", { name: "Actions for Cursor profile" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  const save = page.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(save).toBeEnabled();
  await save.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: {
            id: "cursor-profile",
            name: "Cursor profile",
            modelSelection: { instanceId: "cursor", model: "cursor-model" },
          },
        },
      },
    },
  });
});

it("saves profile routing metadata and MCP delegation toggle", async () => {
  setup();
  await using screen = await render(<Editor />);
  await expect.element(screen.getByText("MCP delegate_task", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Disabled", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Actions for First" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await userEvent.type(page.getByRole("textbox", { name: "Slug", exact: true }), "review");
  await userEvent.type(
    page.getByRole("textbox", { name: "Description", exact: true }),
    "Inspect patches",
  );
  await page.getByRole("checkbox", { name: "MCP delegate_task", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith(
    expect.objectContaining({
      input: {
        patch: {
          updateDelegationProfile: {
            type: "save",
            profile: expect.objectContaining({
              slug: "review",
              description: "Inspect patches",
              capabilities: { mcpDelegate: false },
            }),
          },
        },
      },
    }),
  );
  state.profiles = [
    {
      ...state.profiles[0]!,
      slug: "review",
      description: "Inspect patches",
      capabilities: { mcpDelegate: false },
    },
  ];
  await screen.rerender(<Editor key="disabled-profile" />);
  await expect.element(screen.getByText("Disabled", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("MCP delegate_task", { exact: true }))
    .not.toBeInTheDocument();
});

it("alerts on an out-of-range max concurrent threads value", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    subagentDelegationMode: "native",
    nativeSubagentDefaults: {
      [ProviderInstanceId.make("codex")]: { mode: "override", model: "test-model" },
    },
  };
  await using screen = await render(<Editor />);
  await expandNativeRow(screen, "Example Codex");
  await userEvent.fill(screen.getByRole("spinbutton", { name: "Max concurrent threads" }), "40");
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Max concurrent threads must be a whole number between 1 and 32.");
  await expect
    .element(screen.getByRole("button", { name: "Save changes", exact: true }))
    .toBeDisabled();
});

it("keeps runtime controls saveable when the saved model is missing from the catalog", async () => {
  setup();
  state.providers = [
    {
      ...codexProvider(state.providers[0]!),
      models: [{ slug: "other-model", name: "Other model", isCustom: false, capabilities: null }],
    },
  ];
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    subagentDelegationMode: "native",
    nativeSubagentDefaults: {
      [ProviderInstanceId.make("codex")]: { mode: "override", model: "missing-model" },
    },
  };
  await using screen = await render(<Editor />);
  await expandNativeRow(screen, "Example Codex");
  // A saved model the catalog no longer lists still shows, so the other controls stay saveable.
  await expect
    .element(screen.getByRole("button", { name: /^Native subagent model/ }))
    .toHaveTextContent("missing-model");
  await screen.getByRole("checkbox", { name: "Enable native subagents" }).click();
  await userEvent.fill(screen.getByRole("spinbutton", { name: "Max concurrent threads" }), "4");
  const save = screen.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(save).toBeEnabled();
  await save.click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: {
      patch: {
        nativeSubagentDefaults: {
          codex: {
            mode: "override",
            model: "missing-model",
            enabled: false,
            maxConcurrent: 4,
          },
        },
      },
    },
  });
});

it("resets local edits without an RPC when the server already stores the default", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentDelegationMode: "native" };
  await using screen = await render(<Editor />);
  await expandNativeRow(screen, "Example Codex");
  const maxConcurrent = screen.getByRole("spinbutton", { name: "Max concurrent threads" });
  await userEvent.fill(maxConcurrent, "4");
  expect(state.update).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Reset", exact: true }).click();
  await expect.element(maxConcurrent).toHaveValue(null);
  expect(state.update).not.toHaveBeenCalled();
});

it("saves native model and effort from the instance catalog and Codex runtime controls", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    subagentDelegationMode: "native",
    nativeSubagentDefaults: {
      [ProviderInstanceId.make("codex")]: {
        mode: "override",
        model: "test-model",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    },
  };
  await using screen = await render(<Editor />);
  await expandNativeRow(screen, "Example Codex");
  await screen.getByRole("button", { name: /^Native subagent model/ }).click();
  await page.getByRole("radio", { name: "Low", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("checkbox", { name: "Enable native subagents" }).click();
  await userEvent.fill(screen.getByRole("spinbutton", { name: "Max concurrent threads" }), "4");
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: {
      patch: {
        nativeSubagentDefaults: {
          codex: {
            mode: "override",
            model: "test-model",
            enabled: false,
            maxConcurrent: 4,
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        },
      },
    },
  });
});

it("starts provider rows collapsed and toggles the whole row from the keyboard", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentDelegationMode: "native" };
  await using screen = await render(<Editor />);
  const row = screen.getByRole("button", { name: /Example Codex/ });
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await vi.waitFor(() =>
    expect(screen.getByRole("spinbutton", { name: "Max concurrent threads" }).query()).toBeNull(),
  );

  row.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByRole("spinbutton", { name: "Max concurrent threads" }))
    .toBeVisible();

  await userEvent.keyboard("{Enter}");
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await expect.element(row).toHaveFocus();
  await vi.waitFor(() =>
    expect(screen.getByRole("spinbutton", { name: "Max concurrent threads" }).query()).toBeNull(),
  );
});

it("keeps an unsaved draft across collapse and resets it locally", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentDelegationMode: "native" };
  await using screen = await render(<Editor />);
  const row = await expandNativeRow(screen, "Example Codex");
  await userEvent.fill(screen.getByRole("spinbutton", { name: "Max concurrent threads" }), "4");
  await expect
    .element(screen.getByRole("button", { name: "Save changes", exact: true }))
    .toBeVisible();

  await row.click();
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Unsaved changes", { exact: true })).toBeVisible();

  await row.click();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByRole("spinbutton", { name: "Max concurrent threads" }))
    .toHaveValue(4);
  await screen.getByRole("button", { name: "Reset", exact: true }).click();
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByRole("spinbutton", { name: "Max concurrent threads" }))
    .toHaveValue(null);
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Reset", exact: true }).query()).toBeNull(),
  );
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Save changes", exact: true }).query()).toBeNull(),
  );
});

it("isolates drafts when two environments have the same provider instance", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  await using screen = await render(
    <NativeSubagentDefaultsSettings environmentId={EnvironmentId.make("remote")} />,
  );
  await expandNativeRow(screen, "Example Codex");
  const limit = screen.getByRole("spinbutton", { name: "Max concurrent threads" });
  await userEvent.fill(limit, "4");
  await screen.rerender(
    <NativeSubagentDefaultsSettings environmentId={EnvironmentId.make("other")} />,
  );
  await expandNativeRow(screen, "Example Codex");
  await expect.element(limit).toHaveValue(null);
  await expect.element(screen.getByText("Unsaved changes")).not.toBeInTheDocument();
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps the row expanded after saving and hides the actions once the draft is clean", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentDelegationMode: "native" };
  await using screen = await render(<Editor />);
  const row = await expandNativeRow(screen, "Example Codex");
  await userEvent.fill(screen.getByRole("spinbutton", { name: "Max concurrent threads" }), "4");
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: {
      patch: { nativeSubagentDefaults: { codex: { mode: "inherit", maxConcurrent: 4 } } },
    },
  });
  await expect.element(row).toHaveFocus();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");

  // The saved policy is clean: Save is gone and only Reset remains.
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    subagentDelegationMode: "native",
    nativeSubagentDefaults: {
      [ProviderInstanceId.make("codex")]: { mode: "inherit", maxConcurrent: 4 },
    },
  };
  await screen.rerender(<Editor key="saved-policy" />);
  await expandNativeRow(screen, "Example Codex");
  await expect
    .element(screen.getByRole("spinbutton", { name: "Max concurrent threads" }))
    .toHaveValue(4);
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Save changes", exact: true }).query()).toBeNull(),
  );
  await expect.element(screen.getByRole("button", { name: "Reset", exact: true })).toBeVisible();
});

it("resets a saved policy through the server and keeps the row expanded", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    subagentDelegationMode: "native",
    nativeSubagentDefaults: {
      [ProviderInstanceId.make("codex")]: {
        mode: "override",
        model: "test-model",
        maxConcurrent: 2,
      },
    },
  };
  await using screen = await render(<Editor />);
  const row = await expandNativeRow(screen, "Example Codex");
  await screen.getByRole("button", { name: "Reset", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { patch: { nativeSubagentDefaults: { codex: null } } },
  });
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await expect.element(row).toHaveFocus();

  // The default policy is in place: no actions are meaningful any more.
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentDelegationMode: "native" };
  await screen.rerender(<Editor key="reset-policy" />);
  await expandNativeRow(screen, "Example Codex");
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Reset", exact: true }).query()).toBeNull(),
  );
  await expect
    .element(screen.getByRole("combobox", { name: "Native subagent model for Example Codex" }))
    .toHaveTextContent("Inherit parent model");
});

it("defaults to unified MCP delegation, shows Antigravity with a default inheriting tier, and saves added role tiers", async () => {
  setup();
  state.providers = [
    {
      ...state.providers[0]!,
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      supportsReadOnly: false,
    },
  ];
  await using screen = await render(<Editor />);
  await expect
    .element(screen.getByRole("combobox", { name: "Subagent delegation mode" }))
    .toHaveTextContent("Unified MCP (delegate_task)");
  const row = screen.getByRole("button", { name: /Antigravity/ });
  await expect.element(row.getByText("Default: Inherit parent model")).toBeVisible();
  await row.click();

  await screen.getByRole("button", { name: "Add subagent", exact: true }).click();
  const nameInputs = screen.getByRole("textbox", { name: "Name" }).all();
  const descriptionInputs = screen.getByRole("textbox", { name: "When to use" }).all();
  await userEvent.type(nameInputs[1]!, "Frontend");
  await userEvent.type(descriptionInputs[1]!, "UI and styling tasks");

  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: expect.objectContaining({
            id: "provider:antigravity",
            name: "Antigravity",
            providerInstanceId: "antigravity",
            capabilities: { mcpDelegate: true },
            tiers: [
              expect.objectContaining({ id: "default", slug: "default", name: "Default" }),
              expect.objectContaining({
                slug: "frontend",
                name: "Frontend",
                description: "UI and styling tasks",
              }),
            ],
          }),
        },
      },
    },
  });
});

it("switches delegation mode between MCP and provider native", async () => {
  setup();
  state.providers = [codexProvider(state.providers[0]!)];
  await using screen = await render(<Editor />);
  await screen.getByRole("combobox", { name: "Subagent delegation mode" }).click();
  await page.getByRole("option", { name: "Provider native (Codex / Claude)" }).click();
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { patch: { subagentDelegationMode: "native" } },
  });
});

it("alerts when a non-ASCII subagent name has no slug and enables save once an ASCII slug is entered", async () => {
  setup();
  state.providers = [
    {
      ...state.providers[0]!,
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      supportsReadOnly: false,
    },
  ];
  await using screen = await render(<Editor />);
  await screen.getByRole("button", { name: /Antigravity/ }).click();
  await screen.getByRole("button", { name: "Add subagent", exact: true }).click();
  const nameInputs = screen.getByRole("textbox", { name: "Name" }).all();
  const slugInputs = screen.getByRole("textbox", { name: "Slug" }).all();
  await userEvent.type(nameInputs[1]!, "前端");
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter an ASCII slug (letters, numbers, hyphens) for this subagent.");
  await expect
    .element(screen.getByRole("button", { name: "Save changes", exact: true }))
    .toBeDisabled();
  await userEvent.type(slugInputs[1]!, "frontend");
  await expect
    .element(screen.getByRole("button", { name: "Save changes", exact: true }))
    .toBeEnabled();
});

it("edits an inheriting global agent profile without requiring a fixed model", async () => {
  setup();
  state.profiles = [
    {
      id: "inherit-global",
      name: "General Helper",
      capabilities: { mcpDelegate: true },
      prompt: "Stay concise.",
    },
  ];
  await using screen = await render(<Editor />);
  await expect.element(screen.getByText("Inherit parent model", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Actions for General Helper" }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect
    .element(page.getByRole("combobox", { name: "Agent profile model mode" }))
    .toHaveTextContent("Inherit parent model");
  const name = page.getByRole("textbox", { name: "Agent profile name" });
  await userEvent.clear(name);
  await userEvent.type(name, "General Reviewer");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        updateDelegationProfile: {
          type: "save",
          profile: {
            id: "inherit-global",
            name: "General Reviewer",
            capabilities: { mcpDelegate: true },
            prompt: "Stay concise.",
          },
        },
      },
    },
  });
});
