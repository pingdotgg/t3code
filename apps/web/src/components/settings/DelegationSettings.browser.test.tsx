import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import type { ProjectSettingSources } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { DefaultDelegateModelControl, DelegateRolesEditor } from "./DelegationSettings";
import { listScopedDelegateRoles, type ScopedSettingsPatch } from "./scopedSettings";
import { SettingResetButton } from "./settingsLayout";

const ENVIRONMENT_SOURCES = Object.fromEntries(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "environment"]),
) as ProjectSettingSources;

const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

const codexProvider: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  status: "ready",
  installed: true,
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
  ],
};

const claudeProvider: ServerProvider = {
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  status: "ready",
  installed: true,
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      isCustom: false,
      capabilities: { optionDescriptors: [] },
    },
  ],
};

const providers: readonly ServerProvider[] = [codexProvider, claudeProvider];

function DelegationHarness({
  initialSettings,
  onUpdateSettings,
}: {
  readonly initialSettings: UnifiedSettings;
  readonly onUpdateSettings: (patch: ScopedSettingsPatch) => void;
}) {
  const [settings, setSettings] = useState(initialSettings);

  const updateSettings = (patch: ScopedSettingsPatch): Promise<boolean> => {
    onUpdateSettings(patch);
    setSettings((current) => {
      const nextServerSettings = applyServerSettingsPatch(current, patch);
      return {
        ...current,
        ...nextServerSettings,
        favorites: nextServerSettings.favorites ?? current.favorites,
        providerModelPreferences:
          nextServerSettings.providerModelPreferences ?? current.providerModelPreferences,
      };
    });
    return Promise.resolve(true);
  };

  const resetRoleModel = (roleId: string): Promise<boolean> =>
    updateSettings({ delegateRoles: { [roleId]: { modelSelection: null } } });

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const fallbackSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
  const delegateSelection = settings.defaultDelegateModelSelection ?? fallbackSelection;
  const targets = [
    {
      environmentId: EnvironmentId.make("env-primary"),
      label: "Primary",
      projectId: null,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: settings.defaultModelSelection,
        defaultDelegateModelSelection: settings.defaultDelegateModelSelection,
        delegateRoles: settings.delegateRoles,
      },
      sources: ENVIRONMENT_SOURCES,
    },
  ];
  const scopedRoles = listScopedDelegateRoles({ settings }, targets);
  const reservedRoleSet = new Set(scopedRoles.map(({ role }) => role.id));

  return (
    <StrictMode>
      <div id="default-delegate-model">
        {settings.defaultDelegateModelSelection !== null ? (
          <SettingResetButton
            ariaLabel="Reset default delegation model to inherit from parent thread"
            onClick={() => void updateSettings({ defaultDelegateModelSelection: null })}
          />
        ) : null}
        <DefaultDelegateModelControl
          environmentId={null}
          settings={settings}
          providers={providers}
          entries={entries}
          delegateSelection={delegateSelection}
          mixedDelegate={false}
          modelDisabledReason={() => null}
          onOpenProviderSetup={() => {}}
          onUpdateSettings={updateSettings}
        />
      </div>
      <div id="delegation-roles">
        <DelegateRolesEditor
          environmentId={null}
          settings={settings}
          providers={providers}
          entries={entries}
          targets={targets}
          fallbackSelection={fallbackSelection}
          delegateSelection={delegateSelection}
          reservedRoleSet={reservedRoleSet}
          rolesReadOnly={false}
          rolesManagedBy={undefined}
          canRenameRoles
          multiEnvironment={false}
          modelDisabledReason={() => null}
          onOpenProviderSetup={() => {}}
          onUpdateSettings={updateSettings}
          onResetRoleModel={resetRoleModel}
        />
      </div>
    </StrictMode>
  );
}

function makeInitialSettings(
  delegateRoles: UnifiedSettings["delegateRoles"] = {},
): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    defaultDelegateModelSelection: null,
    delegateRoles,
  };
}

describe("DelegationSettings", () => {
  it("selects and resets the default delegation model and traits", async () => {
    const onUpdateSettings = vi.fn<(patch: ScopedSettingsPatch) => void>();
    await using _screen = await render(
      <DelegationHarness
        initialSettings={makeInitialSettings()}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const delegateTrigger = page.getByRole("button", { name: "Default delegation model" });
    await expect.element(delegateTrigger).toHaveTextContent("Inherit from parent thread");

    await userEvent.click(delegateTrigger);
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/i }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      defaultDelegateModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    });

    const delegationRow = page.elementLocator(document.getElementById("default-delegate-model")!);
    const traitsTrigger = delegationRow.getByRole("button", { name: /Medium/i });
    await userEvent.click(traitsTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /^High$/i }));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      defaultDelegateModelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });

    await userEvent.click(
      page.getByRole("button", {
        name: "Reset default delegation model to inherit from parent thread",
      }),
    );
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      defaultDelegateModelSelection: null,
    });
    await expect.element(delegateTrigger).toHaveTextContent("Inherit from parent thread");
  });

  it("configures role models, thinking level, and enablement inline", async () => {
    const onUpdateSettings = vi.fn<(patch: ScopedSettingsPatch) => void>();
    await using _screen = await render(
      <DelegationHarness
        initialSettings={makeInitialSettings()}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    const reviewerModelTrigger = reviewerRow.getByRole("button", { name: "Reviewer model" });
    await expect.element(reviewerRow.getByText("Reviewer", { exact: true })).toBeInTheDocument();
    await expect.element(reviewerModelTrigger).toHaveTextContent("Inherit from default");

    // Change model and thinking level directly inline on the role row.
    await userEvent.click(reviewerModelTrigger);
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/i }));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: { modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" } },
      },
    });
    await expect.element(reviewerModelTrigger).toHaveTextContent("GPT-5.4");

    const traitsTrigger = reviewerRow.getByRole("button", { name: /Medium/i });
    await userEvent.click(traitsTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /^High$/i }));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: {
          modelSelection: {
            instanceId: codexInstanceId,
            model: "gpt-5.4",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      },
    });

    await userEvent.click(
      reviewerRow.getByRole("button", {
        name: "Reset Reviewer model to inherit from default",
      }),
    );
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { modelSelection: null } },
    });
    await expect.element(reviewerModelTrigger).toHaveTextContent("Inherit from default");

    const reviewerSwitch = reviewerRow.getByRole("switch", { name: "Enable Reviewer role" });
    await userEvent.click(reviewerSwitch);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { enabled: false } },
    });
    await expect.element(reviewerSwitch).toHaveAttribute("aria-checked", "false");

    await userEvent.click(reviewerSwitch);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { enabled: true } },
    });
    await expect.element(reviewerSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("edits a role's description and optional custom prompt inline", async () => {
    const onUpdateSettings = vi.fn<(patch: ScopedSettingsPatch) => void>();
    await using _screen = await render(
      <DelegationHarness
        initialSettings={makeInitialSettings()}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    await userEvent.click(reviewerRow.getByRole("button", { name: "Edit Reviewer role" }));

    const descInput = reviewerRow.getByLabelText("Reviewer description");
    await userEvent.clear(descInput);
    await userEvent.type(descInput, "security and regression audits");

    const promptInput = reviewerRow.getByLabelText("Reviewer prompt");
    await userEvent.type(promptInput, "Audit security and edge cases.");
    await userEvent.click(reviewerRow.getByRole("button", { name: "Save" }));

    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: {
          description: "security and regression audits",
          prompt: "Audit security and edge cases.",
        },
      },
    });

    await userEvent.click(reviewerRow.getByRole("button", { name: "Edit Reviewer role" }));
    await expect
      .element(reviewerRow.getByLabelText("Reviewer description"))
      .toHaveValue("security and regression audits");
    await expect
      .element(reviewerRow.getByLabelText("Reviewer prompt"))
      .toHaveValue("Audit security and edge cases.");
    await userEvent.click(reviewerRow.getByRole("button", { name: "Clear" }));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: { prompt: null },
      },
    });
  });

  it("adds and removes a custom delegation role via the +/- table footer", async () => {
    const onUpdateSettings = vi.fn<(patch: ScopedSettingsPatch) => void>();
    await using _screen = await render(
      <DelegationHarness
        initialSettings={makeInitialSettings()}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const removeButton = page.getByRole("button", { name: "Remove selected role" });
    await expect.element(removeButton).toBeDisabled();

    // Selecting a built-in role keeps the minus button disabled.
    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    await userEvent.click(reviewerRow.getByText("Reviewer", { exact: true }));
    await expect.element(removeButton).toBeDisabled();

    await userEvent.click(page.getByRole("button", { name: "Add role" }));
    await expect
      .element(page.getByRole("heading", { name: "Add delegation role" }))
      .toBeInTheDocument();

    const nameInput = page.getByLabelText("Role name");
    await userEvent.type(nameInput, "security-audit");

    const descInput = page.getByLabelText("When to use (optional)");
    await userEvent.type(descInput, "audit auth boundaries and secrets");

    await userEvent.click(page.getByRole("button", { name: "Role provider and model" }));
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/i }));

    const promptInput = page.getByLabelText("Prompt (optional)");
    await userEvent.type(promptInput, "Focus strictly on threat modeling.");

    await userEvent.click(page.getByRole("button", { name: "Add role" }).last());

    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        "security-audit": {
          description: "audit auth boundaries and secrets",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          prompt: "Focus strictly on threat modeling.",
        },
      },
    });

    const customRow = page.elementLocator(document.getElementById("delegate-role-security-audit")!);
    await expect
      .element(customRow.getByText("security-audit", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(customRow.getByText("audit auth boundaries and secrets", { exact: true }))
      .toBeInTheDocument();
    await expect.element(customRow.getByText("Custom", { exact: true })).toBeInTheDocument();
    await expect
      .element(customRow.getByRole("button", { name: "security-audit model" }))
      .toHaveTextContent("GPT-5.4");

    // Newly added custom role is selected, so minus removes it.
    await expect.element(removeButton).toBeEnabled();
    await userEvent.click(removeButton);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { "security-audit": null },
    });
    expect(document.getElementById("delegate-role-security-audit")).toBeNull();
  });

  it("renames a custom role while preserving its configuration", async () => {
    const onUpdateSettings = vi.fn<(patch: ScopedSettingsPatch) => void>();
    await using _screen = await render(
      <DelegationHarness
        initialSettings={makeInitialSettings({
          "security-audit": {
            enabled: false,
            description: "audit auth boundaries and secrets",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            prompt: "Focus strictly on threat modeling.",
          },
        })}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    const row = page.elementLocator(document.getElementById("delegate-role-security-audit")!);
    await userEvent.click(row.getByRole("button", { name: "Edit security-audit role" }));

    const nameInput = row.getByRole("textbox", { name: "security-audit role name" });
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "reviewer");
    await expect
      .element(row.getByText('A role named "reviewer" already exists.'))
      .toBeInTheDocument();
    await expect.element(row.getByRole("button", { name: "Save" })).toBeDisabled();

    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Threat Model");
    await expect.element(row.getByText('Will be saved as "threat-model".')).toBeInTheDocument();
    await userEvent.click(row.getByRole("button", { name: "Save" }));

    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        "security-audit": null,
        "threat-model": {
          enabled: false,
          description: "audit auth boundaries and secrets",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          prompt: "Focus strictly on threat modeling.",
        },
      },
    });
    expect(document.getElementById("delegate-role-security-audit")).toBeNull();

    const renamedRow = page.elementLocator(document.getElementById("delegate-role-threat-model")!);
    await expect.element(renamedRow.getByText("threat-model", { exact: true })).toBeInTheDocument();
    await expect
      .element(renamedRow.getByText("audit auth boundaries and secrets", { exact: true }))
      .toBeInTheDocument();
  });
});
