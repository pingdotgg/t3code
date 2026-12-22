import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks, refreshToolsCommand } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  refreshToolsCommand: { __brand: "refreshTools" },
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    refreshTools: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/SourceControlToolsSection", () => ({
  SourceControlToolsSection: () => null,
}));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: { refreshTools: refreshToolsCommand },
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === refreshToolsCommand ? mocks.refreshTools : mocks.updateSettings,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => mocks.alert(...args),
  confirm: (...args: unknown[]) => mocks.confirm(...args),
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children, AppTextInput: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./ManagedWorktreesSection", () => ({ ManagedWorktreesSection: () => null }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({
  SettingsRow: ({ label, target }: { label: string; target?: string }) => (
    <div data-settings-row-target={target}>{label}</div>
  ),
}));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.targets,
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets.flatMap(({ environmentId }) =>
          ["project", "second-checkout"].map((id) => ({
            project: { environmentId, id, workspaceRoot: `/work/${id}` },
          })),
        ),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import {
  SettingsEnvironmentMaintenanceRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          threadGroups: false,
          meituanIntegration: false,
          sourceControlToolMaintenance: false,
          toolStatusFollowsSettings: false,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  mocks.refreshTools.mockReset();
  mocks.refreshTools.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("toggles thread groups only for machines that support them", async () => {
    const local = environment("local", "Local");
    local.serverConfig.environment.capabilities.threadGroups = true;
    mocks.targets = [local];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const threadGroups = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Enable thread groups",
    );
    expect(threadGroups).toBeDefined();

    await act(async () => {
      threadGroups!.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { threadGroupsEnabled: true } },
    });
  });

  it("toggles background compaction on the Threads page only outside project scope", async () => {
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Background compaction",
    );
    expect(toggle).toBeDefined();

    await act(async () => {
      toggle!.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { backgroundCompactionEnabled: true } },
    });

    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen key="project-scope" />));
    const hidden = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Background compaction",
    );
    expect(hidden).toBeUndefined();
  });

  it("toggles Suggest next prompt using promptSuggestionPreference on modern servers", async () => {
    const modern = environment("local", "Local");
    modern.serverConfig = {
      ...modern.serverConfig,
      promptSuggestionSettings: true,
      settings: {
        ...modern.serverConfig.settings,
        promptSuggestionPreference: { enabled: true, source: "native" },
      },
    } as ReturnType<typeof environment>["serverConfig"] & {
      promptSuggestionSettings: boolean;
    };
    mocks.targets = [modern];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Suggest next prompt",
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle!.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        patch: { promptSuggestionPreference: { enabled: false, legacyModelEnabled: false } },
      },
    });
  });

  it("falls back to promptSuggestionsEnabled on legacy servers", async () => {
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Suggest next prompt",
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle!.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { promptSuggestionsEnabled: false } },
    });
  });

  it("hides thread groups when the machine does not support them", () => {
    act(() => root.render(<SettingsThreadsRouteScreen />));

    expect(
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].some(
        (button) => button.textContent === "Enable thread groups",
      ),
    ).toBe(false);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });

  it("gates Meituan integration on all selected environments and rescans legacy servers on enable", async () => {
    const legacy = environment("legacy", "Legacy");
    legacy.serverConfig.environment.capabilities.meituanIntegration = true;
    legacy.serverConfig.environment.capabilities.sourceControlToolMaintenance = true;
    legacy.serverConfig.environment.capabilities.toolStatusFollowsSettings = false;
    const unsupported = environment("old", "Old");
    unsupported.serverConfig.environment.capabilities.meituanIntegration = false;
    mocks.targets = [legacy, unsupported];

    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
    const mixedSwitch = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Enable Meituan integration",
    )!;
    expect(mixedSwitch.disabled).toBe(true);
    expect(container.querySelector('[data-settings-row-target="SettingsMeituan"]')).toBeNull();

    const modern = environment("modern", "Modern");
    modern.serverConfig.environment.capabilities.meituanIntegration = true;
    modern.serverConfig.environment.capabilities.sourceControlToolMaintenance = true;
    modern.serverConfig.environment.capabilities.toolStatusFollowsSettings = true;
    mocks.targets = [legacy, modern];

    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen key="capable" />));
    const enabledSwitch = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    ].find((button) => button.textContent === "Enable Meituan integration")!;
    expect(enabledSwitch.disabled).toBe(false);

    await act(async () => {
      enabledSwitch.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "legacy",
      input: { patch: { meituanIntegrationEnabled: true } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "modern",
      input: { patch: { meituanIntegrationEnabled: true } },
    });
    expect(mocks.refreshTools).toHaveBeenCalledExactlyOnceWith({
      environmentId: "legacy",
      input: {},
    });
  });

  it("confirms before disabling Meituan integration and shows the configure link when enabled", async () => {
    const local = environment("local", "Local");
    local.serverConfig.environment.capabilities.meituanIntegration = true;
    local.serverConfig.settings.meituanIntegrationEnabled = true;
    mocks.targets = [local];

    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
    expect(
      container.querySelector('[data-settings-row-target="SettingsMeituan"]')?.textContent,
    ).toBe("Configure Meituan integration");

    const toggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Enable Meituan integration",
    )!;
    await act(async () => {
      toggle.click();
    });

    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    const request = mocks.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    await act(async () => {
      request.onConfirm();
    });

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { meituanIntegrationEnabled: false } },
    });
  });
});
