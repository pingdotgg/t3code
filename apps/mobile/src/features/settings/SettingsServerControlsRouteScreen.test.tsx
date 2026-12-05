import { applyPendingServerSettingsWrites } from "@t3tools/client-runtime/state/pending-settings-writes";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type EnvironmentId,
  type ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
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
vi.mock("@effect/atom-react", async () => {
  const { appAtomRegistry } = await import("../../state/atom-registry");
  const { pendingMobileSettingsWritesAtom } = await import("./pending-server-settings");
  return {
    useAtomValue: (atom: unknown) => {
      const pending = useSyncExternalStore(
        (listener) => appAtomRegistry.subscribe(pendingMobileSettingsWritesAtom, listener),
        () => appAtomRegistry.get(pendingMobileSettingsWritesAtom),
      );
      return atom === pendingMobileSettingsWritesAtom ? pending : AsyncResult.success({});
    },
    useAtomSet: () => () => {},
  };
});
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
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    serverEnvironment: { updateSettings: {} },
    environmentServerConfigsAtom: ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map(),
    ),
  };
});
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
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    selected: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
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
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { pendingMobileSettingsWritesAtom } = await import("./pending-server-settings");
  return {
    useSettingsEnvironmentFilter: () => {
      const pendingWrites = useAtomValue(pendingMobileSettingsWritesAtom);
      const selectedTargets = applyPendingServerSettingsWrites(
        mocks.targets as never,
        pendingWrites,
      );
      return {
        selectedTargets,
        projectGroups: [
          {
            key: "project",
            label: "Project",
            members: mocks.targets.map((target) => ({
              project: { environmentId: target.environmentId, id: "project" },
            })),
          },
        ],
        selectedProjectKey: mocks.projectSelected ? "project" : null,
      };
    },
  };
});

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";
import { __resetMobileSettingsWriterForTests } from "./useSettingsWriter";

function environment(environmentId: string, label: string) {
  return {
    environmentId: environmentId as EnvironmentId,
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

function syncServerConfigs() {
  appAtomRegistry.set(
    environmentServerConfigsAtom as unknown as Atom.Writable<
      ReadonlyMap<EnvironmentId, ServerConfig>
    >,
    new Map(
      mocks.targets.map((target) => [
        target.environmentId,
        target.serverConfig as unknown as ServerConfig,
      ]),
    ),
  );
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
  __resetMobileSettingsWriterForTests();
  syncServerConfigs();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockImplementation(
    async ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { patch: ServerSettingsPatch };
    }) => {
      const current = appAtomRegistry
        .get(environmentServerConfigsAtom)
        .get(environmentId)?.settings;
      return AsyncResult.success(
        current ? applyServerSettingsPatch(current, input.patch) : DEFAULT_SERVER_SETTINGS,
      );
    },
  );
});

afterEach(() => {
  act(() => root.unmount());
  __resetMobileSettingsWriterForTests();
});

describe("SettingsServerControlsRouteScreen", () => {
  it("applies toggle and choice changes immediately without disabling controls while saving", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<ServerSettings>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;
    const radio = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (button) => button.textContent === label,
      )!;

    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("false");
    act(() => toggle("Resume after usage limits").click());

    // Immediately reflects the new value and keeps every control enabled while the RPC is in flight.
    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("true");
    expect(toggle("Resume after usage limits").disabled).toBe(false);
    expect(toggle("Snooze until limits reset").disabled).toBe(false);
    expect(radio("New worktree").disabled).toBe(false);

    // Another setting can be changed immediately before the first save resolves.
    act(() => radio("New worktree").click());
    expect(radio("New worktree").getAttribute("aria-checked")).toBe("true");

    const saved = applyServerSettingsPatch(mocks.targets[0]!.serverConfig.settings, {
      autoResumeLimitedThreads: true,
    });
    await act(async () => pending.resolve(AsyncResult.success(saved)));

    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("true");
    expect(radio("New worktree").getAttribute("aria-checked")).toBe("true");
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
  });

  it("reverts the optimistic state and alerts when a save fails", async () => {
    const pending = Promise.withResolvers<AsyncResult.Failure<never, Error>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    act(() => toggle("Resume after usage limits").click());
    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("true");

    await act(async () => pending.resolve(AsyncResult.failure(Cause.fail(new Error("Offline")))));

    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("false");
    expect(mocks.alert).toHaveBeenCalledOnce();
  });

  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<ServerSettings>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    const saved = applyServerSettingsPatch(mocks.targets[0]!.serverConfig.settings, {
      branchNamingMode: "custom",
    });
    await act(async () => pending.resolve(AsyncResult.success(saved)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("serializes rapid project override edits without disabling switches or dropping the first edit", async () => {
    mocks.projectSelected = true;
    const pending = Promise.withResolvers<AsyncResult.Success<ServerSettings>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    act(() => toggle("Agent browser access").click());
    act(() => toggle("Auto-settle merged threads").click());

    // Both flips appear immediately and neither switch locks out while the first save is in flight.
    expect(toggle("Agent browser access").getAttribute("aria-checked")).toBe("false");
    expect(toggle("Auto-settle merged threads").getAttribute("aria-checked")).toBe("true");
    expect(toggle("Auto-settle merged threads").disabled).toBe(false);
    // Both rewrite the whole project override, so the second waits for the first save's response.
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    const savedFirst = applyServerSettingsPatch(mocks.targets[0]!.serverConfig.settings, {
      projectSettingsOverrides: {
        [ProjectId.make("project")]: { enableAgentBrowserAccess: false },
      },
    });
    await act(async () => pending.resolve(AsyncResult.success(savedFirst)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: {
          projectSettingsOverrides: {
            project: { enableAgentBrowserAccess: false, sidebarAutoSettleOnMerge: true },
          },
        },
      },
    });
  });
  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    syncServerConfigs();
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });
});
