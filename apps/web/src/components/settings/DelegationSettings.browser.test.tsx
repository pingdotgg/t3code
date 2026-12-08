import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts";
import type { ProjectSettingSource, ProjectSettingSources } from "@t3tools/shared/projectSettings";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { ScopedSettingsPatch } from "./scopedSettings";

const ENVIRONMENT_SOURCES = Object.fromEntries(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "environment"]),
) as ProjectSettingSources;

const primaryEnvId = EnvironmentId.make("env-primary");
const secondaryEnvId = EnvironmentId.make("env-secondary");
const projectId = ProjectId.make("project-delegation-test");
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

interface TestTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: ProjectSettingSources;
}

const state = vi.hoisted(() => ({
  scopeKind: "environment" as "environment" | "project" | "all",
  settings: {} as UnifiedSettings,
  targets: [] as TestTarget[],
  environments: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly connection: { readonly phase: "connected" };
    readonly serverConfig: {
      readonly settings: ServerSettings;
      readonly environment: { readonly platform: "linux" };
    };
  }>,
  providersByEnv: new Map<EnvironmentId, readonly ServerProvider[]>(),
  mixedKeys: new Set<string>(),
  rejectWithReason: null as string | null,
  rejectAfterSelectChecks: 0,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
  clearScopedSettings: vi.fn<(keys: readonly string[]) => void>(),
  toastAdd: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/settings/threads", state: {} }) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: ((keys: readonly string[]) =>
    keys.some((key) => state.mixedKeys.has(key))) as never,
  useScopedSettingSource: (() =>
    state.scopeKind === "project" ? "project" : "environment") as never,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: (() => state.updateSettings) as never,
  useClearScopedSettings: (() => state.clearScopedSettings) as never,
  useClearProjectOverrides: (() => vi.fn()) as never,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scopeValue = () =>
    ({
      scope:
        state.scopeKind === "project"
          ? {
              kind: "project",
              projectKey: "proj",
              environmentIds: [primaryEnvId],
              members: [],
            }
          : state.scopeKind === "all"
            ? {
                kind: "all",
                environmentIds: [primaryEnvId, secondaryEnvId],
                members: [],
              }
            : {
                kind: "environment",
                environmentId: primaryEnvId,
                environmentIds: [primaryEnvId],
                members: [],
              },
      target: state.targets[0] ?? null,
      targets: state.targets,
      environments: state.environments,
      connectedEnvironments: state.environments,
    }) as never;
  return {
    ...(await original()),
    useSettingsScope: scopeValue,
    useOptionalSettingsScope: scopeValue,
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: state.environments })) as never,
  usePrimaryEnvironmentId: () => primaryEnvId,
  usePrimaryEnvironment: (() => state.environments[0] ?? null) as never,
  useEnvironmentProviders: () => state.providersByEnv,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (environments: ReadonlyArray<{ environmentId: EnvironmentId }>) =>
    new Set(environments.map((environment) => environment.environmentId)),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: (() =>
    new Map(
      state.environments.map((environment) => [
        environment.environmentId,
        environment.serverConfig,
      ]),
    )) as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  usePrimarySettingsAvailable: () => true,
  useEnvironmentModelPreferences: () => ({ favorites: [], providerModelPreferences: {} }),
  useToggleEnvironmentModelFavorite: () => vi.fn(),
}));

vi.mock(import("./useScopedModelAvailability"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useScopedModelDisabledReason: (settings, entries, textGeneration) => {
      const delegate = actual.useScopedModelDisabledReason(settings, entries, textGeneration);
      return (instanceId, model) => {
        if (state.rejectWithReason !== null) {
          if (state.rejectAfterSelectChecks > 0) {
            state.rejectAfterSelectChecks -= 1;
            return null;
          }
          return state.rejectWithReason;
        }
        return delegate(instanceId, model);
      };
    },
  };
});

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toastAdd,
    },
  };
});

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({
    id,
    title,
    headerAction,
    children,
  }: {
    id?: string;
    title: string;
    headerAction?: ReactNode;
    children: ReactNode;
  }) => (
    <section id={id}>
      <div>
        <h2>{title}</h2>
        {headerAction}
      </div>
      {children}
    </section>
  )) as never,
}));

import { DelegationSettings } from "./DelegationSettings";

const content = () => (
  <StrictMode>
    <RegistryContext.Provider value={appAtomRegistry}>
      <DelegationSettings />
    </RegistryContext.Provider>
  </StrictMode>
);

async function setup(options?: {
  readonly scopeKind?: "environment" | "project" | "all";
  readonly mixedDelegate?: boolean;
  readonly defaultDelegateModelSelection?: UnifiedSettings["defaultDelegateModelSelection"];
  readonly delegateRoles?: UnifiedSettings["delegateRoles"];
}) {
  state.scopeKind = options?.scopeKind ?? "environment";
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    defaultDelegateModelSelection: options?.defaultDelegateModelSelection ?? null,
    delegateRoles: options?.delegateRoles ?? {},
  };
  state.mixedKeys = new Set(options?.mixedDelegate ? ["defaultDelegateModelSelection"] : []);
  state.rejectWithReason = null;
  state.rejectAfterSelectChecks = 0;

  const makeSources = (): ProjectSettingSources => ({
    ...ENVIRONMENT_SOURCES,
    ...(state.scopeKind === "project" && state.settings.defaultDelegateModelSelection !== null
      ? { defaultDelegateModelSelection: "project" as ProjectSettingSource }
      : {}),
  });

  const makeTarget = (environmentId: EnvironmentId, label: string): TestTarget => ({
    environmentId,
    label,
    projectId: state.scopeKind === "project" ? projectId : null,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: state.settings.defaultModelSelection,
      defaultDelegateModelSelection: state.settings.defaultDelegateModelSelection,
      delegateRoles: state.settings.delegateRoles,
    },
    sources: makeSources(),
  });

  const syncTargets = () => {
    const primaryTarget = makeTarget(primaryEnvId, "Primary");
    state.targets =
      state.scopeKind === "all"
        ? [primaryTarget, makeTarget(secondaryEnvId, "Secondary")]
        : [primaryTarget];
    state.environments = state.targets.map((target) => ({
      environmentId: target.environmentId,
      label: target.label,
      connection: { phase: "connected" },
      serverConfig: { settings: target.settings, environment: { platform: "linux" as const } },
    }));
  };
  syncTargets();

  state.providersByEnv = new Map([
    [primaryEnvId, [codexProvider, claudeProvider]],
    [secondaryEnvId, [codexProvider, claudeProvider]],
  ]);
  state.toastAdd.mockReset();

  const screen = await render(content());

  const rerenderState = () => {
    syncTargets();
    void screen.rerender(content());
  };

  state.updateSettings.mockReset();
  state.updateSettings.mockImplementation((patch) => {
    if ("defaultDelegateModelSelection" in patch) {
      state.settings = {
        ...state.settings,
        defaultDelegateModelSelection: patch.defaultDelegateModelSelection ?? null,
      };
      state.mixedKeys.delete("defaultDelegateModelSelection");
    }
    if (patch.delegateRoles !== undefined) {
      const next = { ...state.settings.delegateRoles };
      for (const [role, value] of Object.entries(patch.delegateRoles)) {
        if (value === null || value === undefined) {
          delete next[role];
        } else {
          const existing = Object.hasOwn(next, role) ? { ...next[role] } : {};
          if (value.enabled !== undefined) existing.enabled = value.enabled;
          if (value.description !== undefined) {
            if (value.description === null) delete existing.description;
            else existing.description = value.description;
          }
          if (value.prompt !== undefined) {
            if (value.prompt === null || value.prompt.trim() === "") delete existing.prompt;
            else existing.prompt = value.prompt;
          }
          if (value.modelSelection !== undefined) {
            if (value.modelSelection === null) delete existing.modelSelection;
            else existing.modelSelection = value.modelSelection;
          }
          next[role] = existing;
        }
      }
      state.settings = { ...state.settings, delegateRoles: next };
    }
    rerenderState();
  });

  state.clearScopedSettings.mockReset();
  state.clearScopedSettings.mockImplementation((keys) => {
    if (keys.includes("defaultDelegateModelSelection")) {
      state.settings = { ...state.settings, defaultDelegateModelSelection: null };
      rerenderState();
    }
  });

  return screen;
}

describe("DelegationSettings", () => {
  it("selects and resets the default delegation model and traits", async () => {
    await using _screen = await setup();

    const delegateTrigger = page.getByRole("button", { name: "Default delegation model" });
    await expect.element(delegateTrigger).toHaveTextContent("Inherit from parent thread");

    await userEvent.click(delegateTrigger);
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/i }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      defaultDelegateModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    });

    const delegationRow = page.elementLocator(document.getElementById("default-delegate-model")!);
    const traitsTrigger = delegationRow.getByRole("button", { name: /Medium/i });
    await userEvent.click(traitsTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /^High$/i }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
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
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      defaultDelegateModelSelection: null,
    });
    await expect.element(delegateTrigger).toHaveTextContent("Inherit from parent thread");
  });

  it("configures role models, thinking level, and enablement inline", async () => {
    await using _screen = await setup();

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    const reviewerModelTrigger = reviewerRow.getByRole("button", { name: "Reviewer model" });
    await expect.element(reviewerRow.getByText("Reviewer", { exact: true })).toBeInTheDocument();
    await expect.element(reviewerModelTrigger).toHaveTextContent("Inherit from default");

    // Change model and thinking level directly inline on the role row.
    await userEvent.click(reviewerModelTrigger);
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4/i }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: { modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" } },
      },
    });
    await expect.element(reviewerModelTrigger).toHaveTextContent("GPT-5.4");

    const traitsTrigger = reviewerRow.getByRole("button", { name: /Medium/i });
    await userEvent.click(traitsTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /^High$/i }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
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
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { modelSelection: null } },
    });
    await expect.element(reviewerModelTrigger).toHaveTextContent("Inherit from default");

    const reviewerSwitch = reviewerRow.getByRole("switch", { name: "Enable Reviewer role" });
    await userEvent.click(reviewerSwitch);
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { enabled: false } },
    });
    await expect.element(reviewerSwitch).toHaveAttribute("aria-checked", "false");

    await userEvent.click(reviewerSwitch);
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { reviewer: { enabled: true } },
    });
    await expect.element(reviewerSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("edits a role's description and optional custom prompt inline", async () => {
    await using _screen = await setup();

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    await userEvent.click(reviewerRow.getByRole("button", { name: "Edit Reviewer instructions" }));

    const descInput = reviewerRow.getByLabelText("Reviewer description");
    await userEvent.clear(descInput);
    await userEvent.type(descInput, "security and regression audits");

    const promptInput = reviewerRow.getByLabelText("Reviewer prompt");
    await userEvent.type(promptInput, "Audit security and edge cases.");
    await userEvent.click(reviewerRow.getByRole("button", { name: "Save" }));

    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: {
          description: "security and regression audits",
          prompt: "Audit security and edge cases.",
        },
      },
    });

    await userEvent.click(reviewerRow.getByRole("button", { name: "Edit Reviewer instructions" }));
    await expect
      .element(reviewerRow.getByLabelText("Reviewer description"))
      .toHaveValue("security and regression audits");
    await expect
      .element(reviewerRow.getByLabelText("Reviewer prompt"))
      .toHaveValue("Audit security and edge cases.");
    await userEvent.click(reviewerRow.getByRole("button", { name: "Clear" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: {
        reviewer: { prompt: null },
      },
    });
  });

  it("adds and removes a custom delegation role via the +/- table footer", async () => {
    await using _screen = await setup();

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

    expect(state.updateSettings).toHaveBeenLastCalledWith({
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
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      delegateRoles: { "security-audit": null },
    });
    expect(document.getElementById("delegate-role-security-audit")).toBeNull();
  });

  it("renames a custom role while preserving its configuration", async () => {
    await using _screen = await setup({
      delegateRoles: {
        "security-audit": {
          enabled: false,
          description: "audit auth boundaries and secrets",
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          prompt: "Focus strictly on threat modeling.",
        },
      },
    });

    const row = page.elementLocator(document.getElementById("delegate-role-security-audit")!);
    await userEvent.click(row.getByRole("button", { name: "Rename security-audit role" }));

    const nameInput = row.getByRole("textbox", { name: "Rename security-audit role" });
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

    expect(state.updateSettings).toHaveBeenLastCalledWith({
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

  it("keeps role switches out of mixed state when only another target's model differs", async () => {
    await using screen = await setup({
      scopeKind: "all",
      delegateRoles: {
        reviewer: { modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" } },
      },
    });

    // Secondary target has no reviewer model override, but both targets have reviewer enabled.
    state.targets = [
      state.targets[0]!,
      {
        ...state.targets[1]!,
        settings: {
          ...state.targets[1]!.settings,
          delegateRoles: {},
        },
      },
    ];
    await screen.rerender(content());

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    await expect
      .element(reviewerRow.getByRole("button", { name: "Reviewer model" }))
      .toHaveTextContent("Mixed");
    await expect
      .element(reviewerRow.getByRole("switch", { name: "Enable Reviewer role" }))
      .toHaveAttribute("aria-checked", "true");

    const implRow = page.elementLocator(document.getElementById("delegate-role-implementer")!);
    await expect
      .element(implRow.getByRole("switch", { name: "Enable Implementer role" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("tolerates null prompts and prototype-named roles", async () => {
    await using _screen = await setup({
      delegateRoles: {
        constructor: { modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" } },
        reviewer: { prompt: null },
      },
    });

    const reviewerRow = page.elementLocator(document.getElementById("delegate-role-reviewer")!);
    await expect
      .element(reviewerRow.getByRole("button", { name: "Reviewer model" }))
      .toHaveTextContent("Inherit from default");

    const protoRow = page.elementLocator(document.getElementById("delegate-role-constructor")!);
    await expect
      .element(protoRow.getByRole("button", { name: "constructor model" }))
      .toHaveTextContent("GPT-5.4");

    await userEvent.click(reviewerRow.getByRole("button", { name: "Edit Reviewer instructions" }));
    await expect.element(reviewerRow.getByLabelText("Reviewer prompt")).toHaveValue("");
  });
});
