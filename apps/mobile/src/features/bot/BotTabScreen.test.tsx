import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkItemId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    environments: [] as ReadonlyArray<{ environmentId: string; connectionState: string }>,
    serverConfigs: new Map<
      string,
      { settings: Record<string, unknown>; environment: { label: string } }
    >(),
    dispatch: vi.fn(),
    navigate: vi.fn(),
    showInspector: vi.fn(),
    preferredEnvironmentId: null as string | null,
    workspaceEnvironmentId: undefined as string | null | undefined,
    setPreferredBotEnvironmentId: vi.fn(),
    overview: null as unknown,
    memory: null as unknown,
    pendingCount: 0,
    pendingCountByEnv: new Map<string, number>(),
    threadRoute: null as {
      readonly botTab?: {
        readonly title?: string;
        readonly subtitle?: string | null;
        readonly actions?: ReadonlyArray<{
          readonly accessibilityLabel: string;
          readonly onPress: () => void;
        }>;
        readonly menus?: ReadonlyArray<{
          readonly title: string;
          readonly items: ReadonlyArray<{
            readonly id: string;
            readonly title: string;
            readonly onPress: () => void;
          }>;
        }>;
        readonly feedFooter?: ReactNode;
        readonly composerAccessory?: ReactNode;
        readonly topBanner?: ReactNode;
      };
    } | null,
    commands: {} as Record<string, ReturnType<typeof vi.fn>>,
    permissions: true,
    threadShells: [] as ReadonlyArray<unknown>,
    retryEnvironment: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { readonly expanded?: boolean };
    className?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      className={className}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  ActivityIndicator: () => <span data-testid="activity-indicator" />,
  Keyboard: { dismiss: vi.fn() },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mocks.permissions,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: mocks.dispatch, navigate: mocks.navigate }),
  StackActions: {
    push: (name: string, params?: object) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("../../native/v5-workspace-context", async () => {
  const { createContext } = await import("react");
  return { NativeWorkspaceTabActivityContext: createContext({ headerOnly: true, active: true }) };
});
vi.mock("../../state/use-thread-selection", async () => {
  const { createContext } = await import("react");
  return { ThreadSelectionOverrideContext: createContext(null) };
});
vi.mock("../../state/bot", () => {
  const configuredTargets = () =>
    mocks.environments.flatMap((environment) => {
      const config = mocks.serverConfigs.get(environment.environmentId);
      return config?.settings.botEnabled === true
        ? [
            {
              environmentId: environment.environmentId,
              label: config.environment.label,
              settings: config.settings,
              connectionState: environment.connectionState,
            },
          ]
        : [];
    });
  const targets = () =>
    configuredTargets()
      .filter((target) => target.connectionState === "connected")
      .map(({ connectionState: _connectionState, ...target }) => target);
  const activeTarget = () => {
    const all = configuredTargets();
    const live = (state: string) =>
      state === "connected" || state === "connecting" || state === "reconnecting";
    const chosen =
      (mocks.preferredEnvironmentId !== null
        ? all.find(
            (target) =>
              target.environmentId === mocks.preferredEnvironmentId && live(target.connectionState),
          )
        : undefined) ??
      all.find((target) => target.connectionState === "connected") ??
      all.find((target) => live(target.connectionState)) ??
      (mocks.preferredEnvironmentId !== null
        ? all.find((target) => target.environmentId === mocks.preferredEnvironmentId)
        : undefined) ??
      all[0];
    if (chosen === undefined) return null;
    const { connectionState: _connectionState, ...target } = chosen;
    return target;
  };
  return {
    useActiveBotTargets: targets,
    useActiveBotTarget: activeTarget,
    useActiveBotName: () => {
      const name = activeTarget()?.settings.botName;
      return typeof name === "string" ? name : "Bot";
    },
    useActiveBotPendingCount: (environmentId?: string | null) =>
      environmentId != null && mocks.pendingCountByEnv.has(environmentId)
        ? (mocks.pendingCountByEnv.get(environmentId) ?? 0)
        : mocks.pendingCount,
    usePreferredBotEnvironmentId: () => mocks.preferredEnvironmentId,
    useWorkspaceBotEnvironmentId: () => mocks.workspaceEnvironmentId,
    useBotEnvironmentSnapshot: (environmentId: string | null) => {
      if (environmentId === null) return null;
      const environment = mocks.environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      return {
        present: environment !== undefined,
        connectionState: environment?.connectionState ?? null,
        config: mocks.serverConfigs.get(environmentId),
      };
    },
    setPreferredBotEnvironmentId: (environmentId: string | null) => {
      mocks.preferredEnvironmentId = environmentId;
      mocks.setPreferredBotEnvironmentId(environmentId);
    },
  };
});
vi.mock("../../state/server", () => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    serverEnvironment: {
      ensureBot: token("ensureBot"),
      mutateWechat: token("mutateWechat"),
      wechat: () => token("wechat"),
      updateSettings: token("updateSettings"),
      botMemory: () => token("botMemory"),
      botMemoryUpdate: token("botMemoryUpdate"),
      botRouterOverview: () => token("overview"),
    },
  };
});
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => null,
  useQuietThreadShells: (enabled = true) => (enabled ? mocks.threadShells : []),
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { readonly kind?: string } | null) => {
    if (atom?.kind === "overview") {
      return { data: mocks.overview, refresh: vi.fn() };
    }
    if (atom?.kind === "botMemory") {
      return { data: mocks.memory, refresh: vi.fn(), isPending: false, error: null };
    }
    return { data: null, refresh: vi.fn(), isPending: false, error: null };
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    mocks.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../connection/useRetryEnvironment", () => ({
  useRetryEnvironment: () => mocks.retryEnvironment,
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => () => {},
}));
vi.mock("../threads/ThreadRouteScreen", () => ({
  ThreadRouteScreen: (props: typeof mocks.threadRoute) => {
    mocks.threadRoute = props;
    return null;
  },
}));
vi.mock("../../components/LoadingScreen", () => ({
  LoadingScreen: ({ message }: { message: string }) => (
    <div data-testid="loading-screen">{message}</div>
  ),
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({
    title,
    subtitle,
    actions,
    menus,
  }: {
    title: string;
    subtitle?: string | null;
    actions?: ReadonlyArray<{ accessibilityLabel: string; onPress: () => void }>;
    menus?: ReadonlyArray<{
      title: string;
      items: ReadonlyArray<{ id: string; title: string; onPress: () => void }>;
    }>;
  }) => (
    <div>
      <span data-testid="appbar-title">{title}</span>
      <span data-testid="appbar-subtitle">{subtitle ?? ""}</span>
      {(actions ?? []).map((action) => (
        <button
          key={action.accessibilityLabel}
          aria-label={action.accessibilityLabel}
          onClick={action.onPress}
        >
          {action.accessibilityLabel}
        </button>
      ))}
      {(menus ?? []).map((menu) => (
        <div key={menu.title} data-testid={`menu-${menu.title}`}>
          {menu.items.map((item) => (
            <button key={item.id} aria-label={item.title} onClick={item.onPress}>
              {item.title}
            </button>
          ))}
        </div>
      ))}
    </div>
  ),
}));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: ({
    content,
  }: {
    content?: { readonly panes: ReadonlyArray<{ readonly key: string; render: () => ReactNode }> };
  }) => (
    <div data-testid="inspector">
      {content?.panes.map((pane) => (
        <div key={pane.key}>{pane.render()}</div>
      ))}
    </div>
  ),
  useAdaptiveWorkspaceLayout: () => ({ showInspector: mocks.showInspector }),
}));
vi.mock("../../components/ui/KeyboardSheetBody", () => ({
  KeyboardSheetBody: ({ children, toolbar }: { children?: ReactNode; toolbar?: ReactNode }) => (
    <div>
      {children}
      {toolbar}
    </div>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div data-testid="bot-memory-sheet" data-title={title}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    loading,
    disabled,
  }: {
    label: ReactNode;
    onPress?: () => void;
    loading?: boolean;
    disabled?: boolean;
  }) => (
    <button disabled={disabled || loading === true} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({
    title,
    detail,
    action,
  }: {
    title: string;
    detail: string;
    action?: ReactNode;
  }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{detail}</span>
      {action}
    </div>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, ...props }: { children?: ReactNode; "data-privacy"?: string }) => (
    <span data-privacy={props["data-privacy"]}>{children}</span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    value,
    placeholder,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    placeholder?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("./BotMissionInspector", () => ({
  BotMissionInspector: ({
    activeTab,
    onTabChange,
  }: {
    readonly activeTab: string;
    readonly onTabChange: (tab: string) => void;
  }) => (
    <div data-testid="mission-panel" data-tab={activeTab}>
      <button onClick={() => onTabChange(activeTab === "queue" ? "fleet" : "queue")}>
        toggle mission tab
      </button>
    </div>
  ),
  botMissionTabForView: () => "queue",
}));

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { BotRouteScreen, BotTabThreadScreen } from "./BotTabScreen";

const renderScreen = (environmentId?: string) =>
  act(() =>
    root.render(
      <BotRouteScreen
        route={
          {
            params: environmentId === undefined ? undefined : { environmentId },
          } as never
        }
      />,
    ),
  );

const renderScreenContent = (environmentId?: string) =>
  act(() =>
    root.render(
      <NativeWorkspaceTabActivityContext
        value={{ active: true, isActive: () => true, headerOnly: false }}
      >
        <BotRouteScreen
          route={
            {
              params: environmentId === undefined ? undefined : { environmentId },
            } as never
          }
        />
      </NativeWorkspaceTabActivityContext>,
    ),
  );

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.dispatch.mockClear();
  mocks.showInspector.mockClear();
  mocks.setPreferredBotEnvironmentId.mockClear();
  mocks.preferredEnvironmentId = null;
  mocks.workspaceEnvironmentId = undefined;
  mocks.pendingCountByEnv.clear();
  mocks.environments = [];
  mocks.serverConfigs.clear();
  mocks.overview = null;
  mocks.memory = null;
  mocks.pendingCount = 0;
  mocks.threadRoute = null;
  mocks.commands = {};
  mocks.permissions = true;
  mocks.threadShells = [];
  mocks.retryEnvironment.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
});

const menuItem = (title: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.getAttribute("aria-label") === title,
  );

it("opens Bot settings from the More menu for the active environment", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Bot settings")!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsBot", params: { environmentId: "env" } },
  });
});

it("opens the Mission panel from the header action", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Mission panel")!.click());
  expect(mocks.showInspector).toHaveBeenCalledTimes(1);
});

it("includes Memory & instructions in More and opens the memory sheet", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Memory & instructions")!.click());
  expect(container.querySelector('[data-testid="bot-memory-sheet"]')).not.toBeNull();
  expect(container.textContent).toContain("Memory");
});

it("saves memory and custom instructions from the Memory & instructions sheet", async () => {
  const updateMemory = vi.fn(async () => ({ _tag: "Success", value: {} }));
  const updateSettings = vi.fn(async () => ({ _tag: "Success", value: {} }));
  mocks.commands.botMemoryUpdate = updateMemory;
  mocks.commands.updateSettings = updateSettings;
  mocks.memory = {
    exists: true,
    content: "- old note",
    updatedAt: null,
    revision: "rev-1",
  };
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Memory & instructions")!.click());
  const memoryInput = container.querySelector<HTMLInputElement>('input[aria-label="Bot memory"]')!;
  const instructionsInput = container.querySelector<HTMLInputElement>(
    'input[aria-label="Custom instructions"]',
  )!;
  const typeInto = async (input: HTMLInputElement, value: string) =>
    act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await typeInto(memoryInput, "- new note");
  await typeInto(instructionsInput, "Keep answers short");
  await act(async () => {
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Save",
    );
    expect(save).toBeDefined();
    save!.click();
  });
  expect(updateMemory).toHaveBeenCalledWith({
    environmentId: "env",
    input: { mode: "replace", content: "- new note", expectedRevision: "rev-1" },
  });
  expect(updateSettings).toHaveBeenCalledWith({
    environmentId: "env",
    input: { patch: { botCustomInstructions: "Keep answers short" } },
  });
});

it("pushes the supervision route from the More menu", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Supervision")!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "BotSupervision",
      params: { environmentId: "env", botName: "Bot" },
    },
  });
});

it("hides the supervision entry when no Bot environment is enabled", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
    environment: { label: "Machine" },
  });

  renderScreen();

  expect(menuItem("Supervision")).toBeUndefined();
  expect(menuItem("Bot settings")).toBeDefined();
});

it("pushes Bot settings without an environment when no Bot is enabled", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => menuItem("Bot settings")!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsBot", params: { environmentId: undefined } },
  });
});

it("opens on the preferred environment and switches it from the environment menu", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "connected" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Alpha" },
    environment: { label: "Machine A" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Beta" },
    environment: { label: "Machine B" },
  });

  mocks.preferredEnvironmentId = "env-b";
  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("Beta");

  act(() => menuItem("Machine A")!.click());
  expect(mocks.setPreferredBotEnvironmentId).toHaveBeenCalledWith("env-a");
});

it("shows the pending decision count in the header subtitle", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });
  mocks.pendingCount = 2;
  renderScreen();
  expect(container.querySelector('[data-testid="appbar-subtitle"]')?.textContent).toContain(
    "2 need your call",
  );
});

it("stays on the open Bot environment when it reconnects or another host comes online", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connecting" },
    { environmentId: "env-b", connectionState: "connected" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });

  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");

  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");
  expect(container.querySelector('[data-testid="appbar-subtitle"]')?.textContent).toBe("Gmac Air");
});

it("opens the online Bot from the tab when the remembered environment is offline", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });
  mocks.preferredEnvironmentId = "env-b";

  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("哈基米");
});

it("opens on the explicitly requested Bot environment even if it is temporarily offline", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });
  mocks.preferredEnvironmentId = "env-b";

  renderScreen("env-b");
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");
});

const THREAD_ENV = EnvironmentId.make("env:bot");
const BOT_THREAD = ThreadId.make("thread:bot");
const TARGET_THREAD = ThreadId.make("thread:target");

const approvalItem = {
  id: "approval:1",
  kind: "approval" as const,
  targetThreadId: TARGET_THREAD,
  targetTitle: "Approve the command",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
};

const overviewWith = (inboxItems: ReadonlyArray<unknown>, lanes: ReadonlyArray<unknown> = []) => ({
  botThreadId: BOT_THREAD,
  inboxItems,
  lanes,
  routerContextTokens: null,
  routerContextWindowTokens: null,
  totalBypassedEventCount: 0,
  totalEscalatedEventCount: 0,
  updatedAt: "2026-01-01T00:00:00Z",
});

const renderThreadScreen = () =>
  act(() =>
    root.render(
      <BotTabThreadScreen
        environmentId={THREAD_ENV}
        threadId={BOT_THREAD}
        botName="Bot"
        active
        botChrome={{ title: "Bot", actions: [] }}
        routeParams={{ environmentId: "env:bot", threadId: String(BOT_THREAD) }}
      />,
    ),
  );

const renderSlot = (node: ReactNode) => {
  const host = document.createElement("div");
  const slotRoot = createRoot(host);
  act(() => slotRoot.render(<>{node}</>));
  return {
    host,
    dispose: () => act(() => slotRoot.unmount()),
  };
};

it("keeps the heavy composer accessory out and mounts the mission inspector pane", () => {
  mocks.overview = overviewWith([]);
  renderThreadScreen();

  expect(mocks.threadRoute?.botTab?.composerAccessory).toBeUndefined();
  expect(mocks.threadRoute?.botTab?.feedFooter).toBeNull();
  expect(mocks.threadRoute?.botTab?.topBanner).toBeUndefined();
  expect(container.querySelector('[data-testid="mission-panel"]')).not.toBeNull();
});

it("shows the one-line queue banner with the first pending decision and opens the queue tab", () => {
  mocks.overview = overviewWith([approvalItem]);
  renderThreadScreen();

  const banner = mocks.threadRoute?.botTab?.topBanner;
  expect(banner).not.toBeNull();
  const slot = renderSlot(banner);
  expect(slot.host.textContent).toContain("1 needs your call");
  expect(slot.host.textContent).toContain("Approve the command");
  expect(slot.host.textContent).toContain("Review");

  // The inspector starts on the queue tab; switch away, then the banner returns to it.
  const mission = slot.host.querySelector('[data-testid="mission-panel"]');
  expect(mission).toBeNull();
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-testid="mission-panel"] button')!.click(),
  );
  expect(container.querySelector('[data-testid="mission-panel"]')?.getAttribute("data-tab")).toBe(
    "fleet",
  );
  act(() => slot.host.querySelector<HTMLButtonElement>("button")!.click());
  slot.dispose();
  expect(mocks.showInspector).toHaveBeenCalled();
  expect(container.querySelector('[data-testid="mission-panel"]')?.getAttribute("data-tab")).toBe(
    "queue",
  );
});

it("keeps a zero-service Meituan delivery decision in the one-line queue banner", () => {
  mocks.overview = overviewWith([
    {
      id: "delivery:1",
      kind: "delivery_attention",
      targetThreadId: null,
      targetTitle: "Ship the delivery",
      laneThreadId: null,
      summary: "",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T00:00:00Z",
      resolvedAt: null,
      delivery: {
        workItemId: WorkItemId.make("wi:delivery"),
        projectId: ProjectId.make("proj:1"),
        workItemVersion: 1,
        scopeRevision: 1,
        provider: "meituan",
        issueId: "42",
        issueUrl: "https://ones.example/issues/42",
        repository: "acme/app",
        reason: "needs_confirmation",
        progress: "awaiting_merge",
        requiredPullRequests: 1,
        mergedPullRequests: 1,
        changedServices: 0,
        releasedServices: 0,
        canConfirmScope: true,
        canRefreshDelivery: true,
        pullRequests: [{ url: "https://github.com/acme/app/pull/118", merged: true }],
        services: [],
      },
    },
  ]);
  renderThreadScreen();

  const banner = mocks.threadRoute?.botTab?.topBanner;
  expect(banner).not.toBeNull();
  const slot = renderSlot(banner);
  expect(slot.host.textContent).toContain("1 needs your call");
  expect(slot.host.textContent).toContain("Ship the delivery");
  slot.dispose();
});

it("shows the unavailable state instead of spinning when the connection cannot start the Bot", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });
  mocks.permissions = false;

  renderScreenContent();

  expect(container.textContent).toContain("Bot is unavailable");
  expect(container.textContent).toContain(
    "This connection does not have permission to start Bot on this environment.",
  );
  expect(container.textContent).not.toContain("Starting Bot");
});

it("keeps the Bot screen reachable when its environment is offline and offers reconnect", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "offline" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });

  renderScreenContent();

  expect(container.textContent).toContain("Can't reach Gmac Air");
  expect(container.textContent).not.toContain("Assistant unavailable");
  expect(container.textContent).not.toContain("Starting 七喜");
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === "Reconnect",
  );
  expect(button).toBeDefined();
  act(() => button!.click());
  expect(mocks.retryEnvironment).toHaveBeenCalledWith("env");
});

it("shows a connecting state while the Bot environment reconnects", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "reconnecting" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });

  renderScreenContent();

  expect(container.textContent).toContain("Connecting to Gmac Air");
  expect(container.textContent).not.toContain("Starting 七喜");
});

it("honors a deep-linked environmentId route param and reads that host's pending count", () => {
  mocks.environments = [
    { environmentId: "env:a", connectionState: "connected" },
    { environmentId: "env:b", connectionState: "connected" },
  ];
  mocks.serverConfigs.set("env:a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Alpha", botThreadId: null },
    environment: { label: "Machine A" },
  });
  mocks.serverConfigs.set("env:b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Beta", botThreadId: null },
    environment: { label: "Machine B" },
  });
  mocks.preferredEnvironmentId = "env:a";
  mocks.pendingCountByEnv.set("env:a", 0);
  mocks.pendingCountByEnv.set("env:b", 4);

  renderScreen("env:b");

  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("Beta");
  expect(container.textContent).toContain("Machine B · 4 need your call");

  // Also works when no preferred environment is saved and Machine A is the default.
  mocks.preferredEnvironmentId = null;
  renderScreen("env:b");
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("Beta");
  expect(container.textContent).toContain("Machine B · 4 need your call");
});

// Keep fixture imports referenced for type checking.
void Children;
