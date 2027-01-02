import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { act, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: vi.fn(),
    alert: vi.fn<typeof Alert.alert>(),
    targets: [] as ReturnType<typeof environment>[],
    rerender: () => {},
    clearOverrides: () => {},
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
vi.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
vi.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
vi.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
vi.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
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
vi.mock("../../state/server", () => ({
  serverEnvironment: { updateSettings: {}, settingsValueAtom: () => null },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.targets }),
}));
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
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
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
vi.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
vi.mock("./components/SettingSwitch", () => ({ SettingSwitch: () => null }));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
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
vi.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: { label: string; state: { disabled: boolean } }) => (
    <button role="switch" disabled={props.state.disabled}>
      {props.label}
    </button>
  ),
}));
vi.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
vi.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
vi.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
vi.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/SettingsProjectOverridesSection", () => ({
  SettingsProjectOverridesSection: (props: { onClear: () => void }) => {
    mocks.clearOverrides = props.onClear;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => {
    [, mocks.rerender] = useReducer((count: number) => count + 1, 0);
    return {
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
    };
  },
}));

import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";
import { SettingsLabsRouteScreen } from "./ThreadSettingsSections";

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
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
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
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("shows one alert at a time when two machines silently drop a Labs change", async () => {
    mocks.targets = [environment("local", "Local"), environment("remote", "Remote")];
    mocks.updateSettings.mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
    act(() => root.render(<SettingsLabsRouteScreen />));

    const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    await act(async () => {
      for (const { label, environmentId } of mocks.targets) {
        switches.find((button) => button.textContent === label)!.click();
        expect(mocks.updateSettings).toHaveBeenLastCalledWith({
          environmentId,
          input: { patch: { backgroundCompactionEnabled: true } },
        });
      }
    });

    for (const [index, { label }] of mocks.targets.entries()) {
      expect(mocks.alert).toHaveBeenCalledTimes(index + 1);
      const [, message, buttons] = mocks.alert.mock.lastCall!;
      expect(message).toContain(`${label}: This environment does not support`);
      await act(async () => buttons?.[0]?.onPress?.());
    }
  });

  it("sends text saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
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

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  // regression: #70677 text survives a save that fails after typing for another environment
  it("keeps text whose save fails after typing for another environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const prefix = () => mocks.worktree.texts!.field("branchNamePrefix");
    const show = (target: typeof local) =>
      act(async () => {
        mocks.targets = [target];
        mocks.rerender();
      });
    const first = Promise.withResolvers<AsyncResult.Failure<never, string>>();
    mocks.updateSettings.mockReturnValueOnce(first.promise);

    mocks.targets = [local];
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => prefix().setText("feat/"));
    await show(remote);
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/" } },
    });
    act(() => prefix().setText("fix/"));
    await act(async () => first.resolve(AsyncResult.failure(Cause.fail("offline"))));
    expect(mocks.alert).toHaveBeenCalledOnce();
    await show(local);

    expect(prefix().text).toBe("feat/");
    expect(mocks.worktree.texts!.changed).toBe(true);
    await show(remote);
    expect(prefix().text).toBe("fix/");
  });

  it.each([
    { name: "whose save reached only one of them", typed: ["feat/"] },
    { name: "typed back to the saved value", typed: ["feat/", "t3"] },
  ])("does not send text for two environments $name over a newer one", async ({ typed }) => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const prefix = () => mocks.worktree.texts!.field("branchNamePrefix");
    const show = (...targets: (typeof local)[]) =>
      act(async () => {
        mocks.targets = targets;
        mocks.rerender();
      });
    mocks.updateSettings.mockImplementation(async ({ environmentId }) =>
      environmentId === "remote"
        ? AsyncResult.failure(Cause.fail("offline"))
        : AsyncResult.success(undefined),
    );
    mocks.targets = [local, remote];
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    for (const text of typed) act(() => prefix().setText(text));
    await show(local);
    act(() => prefix().setText("fix/"));
    await act(async () => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "fix/" } },
    });
    local.serverConfig.settings = { ...local.serverConfig.settings, branchNamePrefix: "fix/" };
    await show(local);
    mocks.updateSettings.mockClear();

    await show(local, remote);
    expect(mocks.worktree.texts!.changed).toBe(false);
    await show(local);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it.each([
    { name: "one of its environments", first: ["local", "remote"], reset: ["local"] },
    { name: "a wider selection", first: ["local"], reset: ["local", "remote"] },
  ])("does not send text typed for a project after a reset of $name", async (selections) => {
    const environments = [environment("local", "Local"), environment("remote", "Remote")];
    const show = (ids: readonly string[]) =>
      act(async () => {
        mocks.targets = environments.filter(({ environmentId }) => ids.includes(environmentId));
        mocks.rerender();
      });
    mocks.updateSettings.mockImplementation(async ({ environmentId }) =>
      environmentId === "remote"
        ? AsyncResult.failure(Cause.fail("offline"))
        : AsyncResult.success(undefined),
    );
    mocks.projectSelected = true;
    mocks.targets = environments.filter((target) =>
      selections.first.includes(target.environmentId),
    );
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    await show(selections.reset);
    expect(mocks.updateSettings).toHaveBeenCalled();
    await act(async () => mocks.clearOverrides());
    mocks.updateSettings.mockClear();

    await show(selections.first);
    expect(mocks.worktree.texts!.changed).toBe(false);
    await show(selections.reset);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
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
