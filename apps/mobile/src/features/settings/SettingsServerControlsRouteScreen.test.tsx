import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  hostOverrideEntryKey,
  ProjectId,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    projectSelected: false,
    selectedIds: null as Set<string> | null,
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
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (id: string) => !mocks.readOnly.has(id),
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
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
vi.mock("./SyncedItemsSection", () => ({
  SyncedItemsSection: ({ environmentId }: { environmentId: EnvironmentId }) => (
    <section data-items-for={environmentId} />
  ),
}));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    rowAccessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    rowAccessibilityLabel?: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={rowAccessibilityLabel}
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({
  SettingsRow: ({
    label,
    value,
    disabled,
    onPress,
  }: {
    label: string;
    value?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label} {value}
    </button>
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
    selectedIds: mocks.selectedIds,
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
          settingsSync: false,
          settingsSyncItems: false,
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
  mocks.selectedIds = null;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("keeps named edits local even when every connected environment was selected", async () => {
    const studio = environment("studio", "Studio");
    studio.serverConfig.environment.capabilities.settingsSync = true;
    mocks.targets = [studio, environment("old", "Old")];
    mocks.selectedIds = new Set(["studio", "old"]);
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    await act(async () => mocks.branchNaming.onChange({ branchNamePrefix: "dev/" }));
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "studio",
      input: {
        patch: { branchNamePrefix: "dev/", settingsSyncLocalOverrides: { branchNamePrefix: true } },
      },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "old",
      input: { patch: { branchNamePrefix: "dev/" } },
    });
  });

  it("opts in and rejoins one machine from Maintenance without writing to a guest or legacy server", async () => {
    const id = EnvironmentId.make("studio");
    const studio = environment(id, "Studio");
    const guest = environment("guest", "Guest");
    studio.serverConfig.environment.capabilities.settingsSync = true;
    guest.serverConfig.environment.capabilities.settingsSync = true;
    mocks.targets = [studio, guest, environment("old", "Old")];
    mocks.readOnly.add("guest");
    const buttons = (label: string) =>
      [...container.querySelectorAll("button")].filter((button) => button.textContent === label);
    const itemHosts = () =>
      [...container.querySelectorAll<HTMLElement>("[data-items-for]")].map(
        (section) => section.dataset.itemsFor,
      );
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
    expect(itemHosts()).toEqual([]);
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].filter(
      (button) => ["Studio", "Guest", "Old"].includes(button.textContent ?? ""),
    );
    expect(toggles).toHaveLength(2);
    expect(toggles.map((toggle) => toggle.getAttribute("aria-label"))).toEqual([
      "Sync settings across environments, Studio",
      "Sync settings across environments, Guest",
    ]);
    expect(toggles[1]?.disabled).toBe(true);
    await act(async () => toggles[0]!.click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: id,
      input: { patch: { syncSettingsEnabled: true } },
    });
    const synced = environment(id, "Studio");
    synced.serverConfig.environment.capabilities.settingsSync = true;
    synced.serverConfig.settings.syncSettingsEnabled = true;
    synced.serverConfig.environment.capabilities.settingsSyncItems = true;
    guest.serverConfig.settings.syncSettingsEnabled = true;
    synced.serverConfig.settings.syncedSettings = {
      [hostOverrideEntryKey(id, "defaultAutoPull")]: {
        value: false,
        stamp: { envId: id, ms: 1, counter: 0 },
      },
    };
    mocks.targets = [synced, guest, environment("old", "Old")];
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen key="enabled" />));
    expect(itemHosts()).toEqual([id]);
    expect(container.textContent).toContain("Use synced value");
    const rejoin = buttons("Automatically pull Use synced value · Studio")[0]!;
    mocks.readOnly.add(id);
    await act(async () => rejoin.click());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    mocks.readOnly.delete(id);
    await act(async () => rejoin.click());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: id,
      input: { patch: { settingsSyncLocalOverrides: { defaultAutoPull: false } } },
    });
    mocks.projectSelected = true;
    act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen key="project" />));
    expect(itemHosts()).toEqual([]);
    expect(buttons("Studio")).toHaveLength(0);
  });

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
});
