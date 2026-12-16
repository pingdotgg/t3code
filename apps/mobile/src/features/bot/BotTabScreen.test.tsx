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
    preferredEnvironmentId: null as string | null,
    workspaceEnvironmentId: undefined as string | null | undefined,
    setPreferredBotEnvironmentId: vi.fn(),
    overview: null as unknown,
    threadRoute: null as {
      readonly botTab?: {
        readonly composerAccessory?: ReactNode;
        readonly feedFooter?: ReactNode;
      };
    } | null,
    appendDraft: vi.fn(),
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
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityState?: { readonly expanded?: boolean };
  }) => (
    <button disabled={disabled} aria-expanded={accessibilityState?.expanded} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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
      botWatchdogAction: token("botWatchdogAction"),
      botRouterDismissInboxItem: token("dismissInboxItem"),
      botRouterDismissInboxItems: token("dismissInboxItems"),
      mutateWorkItem: token("mutateWorkItem"),
      refreshWorkItemDelivery: token("refreshWorkItemDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      botRouterOverview: () => token("overview"),
    },
  };
});
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => null,
  useQuietThreadShells: (enabled = true) => (enabled ? mocks.threadShells : []),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: mocks.appendDraft,
  getComposerDraftSnapshot: () => ({ text: "" }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.overview, refresh: vi.fn() }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    mocks.commands[resource.kind ?? ""] ?? vi.fn(),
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
      items: ReadonlyArray<
        | { id: string; title: string; onPress: () => void }
        | { id: string; title: string; items: ReadonlyArray<unknown> }
      >;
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
          {menu.items.map((item) =>
            "items" in item ? null : (
              <button key={item.id} aria-label={item.title} onClick={item.onPress}>
                {item.title}
              </button>
            ),
          )}
        </div>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div data-testid="bot-queue-sheet" data-title={title}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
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
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, ...props }: { children?: ReactNode; "data-privacy"?: string }) => (
    <span data-privacy={props["data-privacy"]}>{children}</span>
  ),
}));

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { ComposerKeyboardVisibleContext } from "../threads/composerKeyboardContext";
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
  mocks.setPreferredBotEnvironmentId.mockClear();
  mocks.preferredEnvironmentId = null;
  mocks.workspaceEnvironmentId = undefined;
  mocks.environments = [];
  mocks.serverConfigs.clear();
  mocks.overview = null;
  mocks.threadRoute = null;
  mocks.appendDraft.mockClear();
  mocks.commands = {};
  mocks.permissions = true;
  mocks.threadShells = [];
  mocks.retryEnvironment.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
});

const settingsButton = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Bot settings"]');
const supervisionButton = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Supervision"]');

it("opens the Bot settings page for the active environment", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => settingsButton()!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsBot", params: { environmentId: "env" } },
  });
});

it("pushes the supervision route from the header-only Bot tab", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => supervisionButton()!.click());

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

  expect(supervisionButton()).toBeNull();
  expect(settingsButton()).not.toBeNull();
});

it("pushes Bot settings without an environment when no Bot is enabled", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => settingsButton()!.click());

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

  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Machine A"]')!.click());
  expect(mocks.setPreferredBotEnvironmentId).toHaveBeenCalledWith("env-a");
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

  // Gmac finishes connecting while Gmac Air briefly drops offline: BotRouteScreen stays on 七喜
  // and keeps naming its host instead of flashing the subtitle away.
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
  // The remembered host lingers after leaving Bot, but the tab entry has no route parameter.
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

const deliveryItem = {
  id: "delivery:1",
  kind: "delivery_attention" as const,
  targetThreadId: null,
  targetTitle: "Ship the card",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  delivery: {
    workItemId: WorkItemId.make("wi:1"),
    projectId: ProjectId.make("proj:1"),
    workItemVersion: 1,
    scopeRevision: 1,
    provider: "meituan" as const,
    issueId: "42",
    issueUrl: "https://ones.example/42",
    repository: "repo",
    reason: "needs_confirmation" as const,
    progress: "needs_confirmation" as const,
    requiredPullRequests: 1,
    mergedPullRequests: 0,
    changedServices: 1,
    releasedServices: 0,
    canConfirmScope: false,
    canRefreshDelivery: false,
  },
};

const triageItem = {
  id: "triage:1",
  kind: "triage_proposal" as const,
  targetThreadId: null,
  targetTitle: "Fix the card",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  triage: {
    projectId: ProjectId.make("proj:1"),
    projectTitle: "Business",
    tracker: "meituan" as const,
    host: "ones.example",
    scope: "repo",
    issueKey: "2048001",
    displayKey: "#2048001",
    issueUrl: "https://ones.example/2048001",
    title: "Fix the card",
    problemSummary: "It overflows.",
    suspectedFiles: ["BotInboxCard.tsx"],
    missingInfo: "None.",
    clarificationPrompt: "",
  },
};

const MATCHED_THREAD = ThreadId.make("thread:matched");
const matchedTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    matchedThread: {
      threadId: MATCHED_THREAD,
      projectId: ProjectId.make("proj:1"),
      projectTitle: "Business",
      title: "Asset inventory work",
      branch: "lg/asset-inventory-mvp",
      reason: "Touches the same inventory schema.",
    },
  },
};

const multiProjectTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    candidateProjects: [
      { projectId: ProjectId.make("proj:1"), projectTitle: "Business" },
      { projectId: ProjectId.make("proj:2"), projectTitle: "Platform" },
    ],
  },
};

const matchedMultiProjectTriageItem = {
  ...multiProjectTriageItem,
  triage: {
    ...multiProjectTriageItem.triage,
    matchedThread: {
      threadId: MATCHED_THREAD,
      projectId: ProjectId.make("proj:1"),
      projectTitle: "Business",
      title: "Asset inventory work",
      branch: "lg/asset-inventory-mvp",
      reason: "Touches the same inventory schema.",
    },
  },
};

const overviewWith = (inboxItems: ReadonlyArray<unknown>, lanes: ReadonlyArray<unknown> = []) => ({
  botThreadId: BOT_THREAD,
  inboxItems,
  lanes,
  routerContextTokens: null,
  routerContextWindowTokens: null,
  totalBypassedEventCount: 0,
});

const TARGET_THREAD = ThreadId.make("thread:target");
const TARGET_LANE = ThreadId.make("bot:lane:thread:target");

const laneFor = (laneExists: boolean) => ({
  targetThreadId: TARGET_THREAD,
  laneThreadId: TARGET_LANE,
  targetTitle: "Lane work",
  laneStatus: null,
  laneExists,
  bypassedEventCount: 0,
  escalatedEventCount: 0,
  lastEventAt: null,
  lastEventSummary: null,
  lanePath: null,
});

const approvalItem = {
  id: "approval:1",
  kind: "approval" as const,
  targetThreadId: TARGET_THREAD,
  targetTitle: "Approve the command",
  laneThreadId: TARGET_LANE,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
};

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

const buttonByLabelIn = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );

const clickButtonIn = (host: HTMLElement, label: string) => {
  const button = buttonByLabelIn(host, label);
  expect(button).toBeDefined();
  button!.click();
};

it("mounts no composer accessory when the inbox is empty", () => {
  mocks.overview = null;
  renderThreadScreen();
  expect(mocks.threadRoute?.botTab?.composerAccessory).toBeNull();
  expect(mocks.threadRoute?.botTab?.feedFooter).toBeNull();
});

const openQueueSheet = (host: HTMLElement) => {
  act(() => {
    const trigger = host.querySelector("button[aria-expanded]");
    expect(trigger).not.toBeNull();
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

it("mounts the dock for a pending decision, keeps the feed clean, and opens the ledger tab from the sheet", () => {
  mocks.overview = overviewWith([deliveryItem]);
  renderThreadScreen();

  expect(mocks.threadRoute?.botTab?.feedFooter).toBeNull();
  const accessory = mocks.threadRoute?.botTab?.composerAccessory;
  expect(accessory).not.toBeNull();

  const slot = renderSlot(accessory);
  openQueueSheet(slot.host);
  act(() => clickButtonIn(slot.host, "Open ledger"));
  slot.dispose();

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "BotSupervision",
      params: { environmentId: THREAD_ENV, botName: "Bot", initialTab: "ledger" },
    },
  });
});

it("opens the target thread instead of a lane the server never created", () => {
  mocks.overview = overviewWith([approvalItem], [laneFor(false)]);
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);

  expect(buttonByLabelIn(slot.host, "Open thread")).not.toBeUndefined();
  expect(buttonByLabelIn(slot.host, "Open lane")).toBeUndefined();
  act(() => clickButtonIn(slot.host, "Open thread"));
  slot.dispose();

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { environmentId: THREAD_ENV, threadId: TARGET_THREAD },
    },
  });
});

it("keeps Open thread reachable when an escalated approval also has an existing lane", () => {
  mocks.overview = overviewWith([approvalItem], [laneFor(true)]);
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);

  expect(buttonByLabelIn(slot.host, "Open thread")).not.toBeUndefined();
  expect(buttonByLabelIn(slot.host, "Open lane")).not.toBeUndefined();
  act(() => clickButtonIn(slot.host, "Open thread"));
  slot.dispose();

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { environmentId: THREAD_ENV, threadId: TARGET_THREAD },
    },
  });
});

it("opens the lane row's target thread when the lane does not exist", () => {
  mocks.overview = overviewWith([], [laneFor(false)]);
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);

  act(() => {
    const trigger = slot.host.querySelector("button[aria-expanded]");
    expect(trigger).not.toBeNull();
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  act(() => clickButtonIn(slot.host, "View"));
  slot.dispose();

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { environmentId: THREAD_ENV, threadId: TARGET_THREAD },
    },
  });
});

it("clarifies into the visible Bot thread without pushing a duplicate route", async () => {
  mocks.overview = overviewWith([triageItem]);
  mocks.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success",
    value: {
      ok: true,
      action: "clarify",
      threadId: BOT_THREAD,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: "Why does it overflow?",
      message: null,
    },
  }));

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  await act(async () => clickButtonIn(slot.host, "Clarify"));
  slot.dispose();

  expect(mocks.appendDraft).toHaveBeenCalledWith(expect.any(String), "Why does it overflow?");
  expect(mocks.dispatch).not.toHaveBeenCalledWith({
    type: "PUSH",
    payload: expect.objectContaining({ name: "Thread" }),
  });
});

it("continues a matched active thread from the mobile queue sheet", async () => {
  mocks.overview = overviewWith([matchedTriageItem]);
  mocks.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success",
    value: {
      ok: true,
      action: "continue_thread",
      threadId: MATCHED_THREAD,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: null,
      message: null,
    },
  }));

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  expect(slot.host.textContent).toContain("Active thread");
  expect(slot.host.textContent).toContain("Asset inventory work");
  expect(slot.host.textContent).toContain("lg/asset-inventory-mvp");
  await act(async () => clickButtonIn(slot.host, "Continue thread"));
  slot.dispose();

  expect(mocks.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: THREAD_ENV,
    input: { itemId: "triage:1", action: "continue_thread", threadId: MATCHED_THREAD },
  });
  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { environmentId: THREAD_ENV, threadId: MATCHED_THREAD },
    },
  });
});

it("switches the candidate project for a mobile triage card", async () => {
  mocks.overview = overviewWith([multiProjectTriageItem]);
  mocks.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success",
    value: {
      ok: true,
      action: "start_lane",
      threadId: null,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: null,
      message: null,
    },
  }));

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  await act(async () => clickButtonIn(slot.host, "Platform"));
  expect(slot.host.textContent).toContain("Platform");
  await act(async () => clickButtonIn(slot.host, "Start lane"));
  expect(mocks.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: THREAD_ENV,
    input: { itemId: "triage:1", action: "start_lane", projectId: "proj:2" },
  });
  slot.dispose();
});

it("switches a matched mobile triage to start_lane when another candidate project is selected", async () => {
  mocks.overview = overviewWith([matchedMultiProjectTriageItem]);
  mocks.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success",
    value: {
      ok: true,
      action: "start_lane",
      threadId: null,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: null,
      message: null,
    },
  }));

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  expect(buttonByLabelIn(slot.host, "Continue thread")).not.toBeUndefined();
  expect(
    [...slot.host.querySelectorAll('[data-privacy="project"]')].filter(
      (element) => element.textContent === "Business",
    ).length,
  ).toBeGreaterThanOrEqual(3);

  await act(async () => clickButtonIn(slot.host, "Platform"));
  expect(buttonByLabelIn(slot.host, "Start lane")).not.toBeUndefined();
  expect(buttonByLabelIn(slot.host, "Start new lane")).toBeUndefined();

  await act(async () => clickButtonIn(slot.host, "Business"));
  expect(buttonByLabelIn(slot.host, "Continue thread")).not.toBeUndefined();

  await act(async () => clickButtonIn(slot.host, "Platform"));
  await act(async () => clickButtonIn(slot.host, "Start lane"));
  expect(mocks.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: THREAD_ENV,
    input: { itemId: "triage:1", action: "start_lane", projectId: "proj:2" },
  });
  slot.dispose();
});

it("shows candidate projects read-only on mobile without triage permission", () => {
  mocks.permissions = false;
  mocks.overview = overviewWith([multiProjectTriageItem]);
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);

  expect(slot.host.textContent).toContain("Business");
  expect(buttonByLabelIn(slot.host, "Business")).toBeUndefined();
  expect(buttonByLabelIn(slot.host, "Platform")).toBeUndefined();
  slot.dispose();
});

it("yields the running-only queue dock while the keyboard is open, but keeps pending decisions visible", () => {
  mocks.overview = overviewWith([], [laneFor(false)]);
  renderThreadScreen();
  const runningOnly = renderSlot(
    <ComposerKeyboardVisibleContext value={true}>
      {mocks.threadRoute?.botTab?.composerAccessory}
    </ComposerKeyboardVisibleContext>,
  );
  expect(runningOnly.host.querySelector("button[aria-expanded]")).toBeNull();
  runningOnly.dispose();

  mocks.overview = overviewWith([approvalItem], [laneFor(false)]);
  renderThreadScreen();
  const withDecision = renderSlot(
    <ComposerKeyboardVisibleContext value={true}>
      {mocks.threadRoute?.botTab?.composerAccessory}
    </ComposerKeyboardVisibleContext>,
  );
  expect(withDecision.host.querySelector("button[aria-expanded]")).not.toBeNull();
  withDecision.dispose();
});

it("shows a failed lane on a completed target as a muted lane error instead of a failed task", () => {
  mocks.overview = overviewWith(
    [],
    [{ ...laneFor(true), targetStatus: "completed", laneStatus: "failed" }],
  );
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  const dots = () =>
    [...slot.host.querySelectorAll<HTMLElement>("div")].filter(
      (element) =>
        element.className.includes("size-2") && element.className.includes("rounded-full"),
    );
  expect(slot.host.textContent).toContain("1 supervised task");
  expect(slot.host.textContent).not.toContain("1 task failed");
  expect(dots()[0]?.className).toContain("bg-foreground-muted/50");
  expect(slot.host.querySelector(".bg-danger-foreground")).toBeNull();

  openQueueSheet(slot.host);
  expect(slot.host.textContent).toContain("Lane error");
  expect(slot.host.querySelector(".bg-danger-foreground")).toBeNull();
  slot.dispose();
});

it("converges a stale failed target status to the live completed shell", () => {
  mocks.threadShells = [
    {
      environmentId: THREAD_ENV,
      id: TARGET_THREAD,
      title: "Lane work",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      source: { status: "completed", pendingBackgroundTasks: [] },
    },
    {
      environmentId: THREAD_ENV,
      id: TARGET_LANE,
      title: "Lane: Lane work",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      source: { status: "completed", pendingBackgroundTasks: [] },
    },
  ];
  mocks.overview = overviewWith(
    [],
    [{ ...laneFor(true), targetStatus: "failed", laneStatus: "failed" }],
  );
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  const dots = () =>
    [...slot.host.querySelectorAll<HTMLElement>("div")].filter(
      (element) =>
        element.className.includes("size-2") && element.className.includes("rounded-full"),
    );
  expect(slot.host.textContent).toContain("1 supervised task");
  expect(slot.host.textContent).not.toContain("1 task failed");
  expect(dots()[0]?.className).toContain("bg-foreground-muted/50");
  expect(slot.host.querySelector(".bg-danger-foreground")).toBeNull();

  openQueueSheet(slot.host);
  expect(slot.host.textContent).not.toContain("Lane error");
  slot.dispose();
});

it("pins Open supervision inside the queue sheet and opens the supervision route", () => {
  mocks.overview = overviewWith([approvalItem], [laneFor(true)]);
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);

  expect(buttonByLabelIn(slot.host, "Open supervision")).toBeUndefined();
  act(() => {
    const trigger = slot.host.querySelector("button[aria-expanded]");
    expect(trigger).not.toBeNull();
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  const sheet = slot.host.querySelector<HTMLElement>('[data-testid="bot-queue-sheet"]');
  expect(sheet).not.toBeNull();
  const openSupervision = buttonByLabelIn(sheet!, "Open supervision");
  expect(openSupervision).not.toBeUndefined();
  act(() => openSupervision!.click());
  slot.dispose();

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "BotSupervision",
      params: { environmentId: THREAD_ENV, botName: "Bot" },
    },
  });
});

it("groups repeated mentions and milestones inside the mobile queue sheet and clears them in one batch", async () => {
  mocks.commands.dismissInboxItems = vi.fn(async () => ({
    _tag: "Success",
    value: { ok: true, dismissedCount: 3, dismissedIds: ["ms:1", "m:2", "m:1"] },
  }));
  mocks.overview = overviewWith([
    {
      id: "ms:1",
      kind: "milestone_ready" as const,
      targetThreadId: TARGET_THREAD,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Run completed",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T01:00:00Z",
      resolvedAt: null,
    },
    {
      id: "m:1",
      kind: "mention" as const,
      targetThreadId: TARGET_THREAD,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Mentioned",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T02:00:00Z",
      resolvedAt: null,
    },
    {
      id: "m:2",
      kind: "mention" as const,
      targetThreadId: TARGET_THREAD,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Mentioned",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T03:00:00Z",
      resolvedAt: null,
    },
  ]);

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  expect(slot.host.textContent).toContain("×3");
  await act(async () => clickButtonIn(slot.host, "Clear all"));
  slot.dispose();

  expect(mocks.commands.dismissInboxItems).toHaveBeenCalledWith({
    environmentId: THREAD_ENV,
    input: { itemIds: ["ms:1", "m:2", "m:1"] },
  });
});

it("keeps the mobile queue dock mounted for handled receipts after the final inbox item is dismissed", async () => {
  mocks.commands.dismissInboxItems = vi.fn(async () => ({
    _tag: "Success",
    value: { ok: true, dismissedCount: 1, dismissedIds: ["m:only"] },
  }));
  mocks.overview = overviewWith(
    [
      {
        id: "m:only",
        kind: "mention" as const,
        targetThreadId: TARGET_THREAD,
        targetTitle: "Final update",
        laneThreadId: null,
        summary: "Mentioned",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T03:00:00Z",
        resolvedAt: null,
      },
    ],
    [],
  );

  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  openQueueSheet(slot.host);
  await act(async () => clickButtonIn(slot.host, "Clear all"));
  slot.dispose();

  mocks.overview = overviewWith([], []);
  renderThreadScreen();
  expect(mocks.threadRoute?.botTab?.composerAccessory).not.toBeNull();

  const afterSlot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  expect(afterSlot.host.textContent).toContain("1 handled");
  openQueueSheet(afterSlot.host);
  expect(afterSlot.host.textContent).toContain("Handled");
  expect(afterSlot.host.textContent).toContain("Dismissed · Final update");
  afterSlot.dispose();
});

const laneWithState = (input: {
  readonly id: string;
  readonly title: string;
  readonly laneStatus?: string | null;
  readonly targetStatus?: string;
  readonly targetHasPendingApprovals?: boolean;
  readonly targetHasPendingUserInput?: boolean;
}) => ({
  targetThreadId: ThreadId.make(`thread:${input.id}`),
  laneThreadId: ThreadId.make(`bot:lane:thread:${input.id}`),
  targetTitle: input.title,
  laneStatus: input.laneStatus ?? null,
  laneExists: true,
  bypassedEventCount: 0,
  escalatedEventCount: 0,
  lastEventAt: null,
  lastEventSummary: null,
  lanePath: null,
  ...(input.targetStatus === undefined ? {} : { targetStatus: input.targetStatus }),
  ...(input.targetHasPendingApprovals === undefined
    ? {}
    : { targetHasPendingApprovals: input.targetHasPendingApprovals }),
  ...(input.targetHasPendingUserInput === undefined
    ? {}
    : { targetHasPendingUserInput: input.targetHasPendingUserInput }),
});

const laneDotIn = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("div")].find(
    (element) => element.className.includes("size-2") && element.className.includes("rounded-full"),
  )?.className ?? "";

it("does not report completed lanes as running and paints idle lane dots muted", () => {
  mocks.overview = overviewWith(
    [],
    [
      laneWithState({ id: "idle", title: "Idle work" }),
      laneWithState({
        id: "completed",
        title: "Completed work",
        laneStatus: "completed",
        targetStatus: "completed",
      }),
    ],
  );
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  const trigger = slot.host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

  expect(slot.host.textContent).toContain("2 supervised tasks");
  expect(slot.host.textContent).not.toContain("lane running");
  expect(laneDotIn(trigger)).toContain("bg-foreground-muted/50");

  openQueueSheet(slot.host);
  const sheet = slot.host.querySelector<HTMLElement>('[data-testid="bot-queue-sheet"]')!;
  expect(sheet.textContent).toContain("Supervised tasks");
  for (const title of ["Idle work", "Completed work"]) {
    const titleNode = [...sheet.querySelectorAll("span")].find(
      (element) => element.textContent === title,
    );
    expect(titleNode, title).toBeDefined();
    expect(laneDotIn(titleNode!.parentElement!)).toContain("bg-foreground-muted/50");
  }
  slot.dispose();
});

it("paints running, failed, and attention lanes with distinct dock and row dots", () => {
  const cases = [
    {
      lane: laneWithState({ id: "running", title: "Running work", targetStatus: "running" }),
      copy: "1 task running",
      dot: "bg-adaptive-emerald-600-400",
    },
    {
      lane: laneWithState({ id: "failed", title: "Failed work", targetStatus: "failed" }),
      copy: "1 task failed",
      dot: "bg-danger-foreground",
    },
    {
      lane: laneWithState({
        id: "attention",
        title: "Attention work",
        targetHasPendingApprovals: true,
      }),
      copy: "1 task needs input",
      dot: "bg-warning-foreground",
    },
  ] as const;

  for (const entry of cases) {
    mocks.overview = overviewWith([], [entry.lane]);
    renderThreadScreen();
    const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
    const trigger = slot.host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

    expect(slot.host.textContent, entry.copy).toContain(entry.copy);
    expect(laneDotIn(trigger), entry.copy).toContain(entry.dot);

    openQueueSheet(slot.host);
    const sheet = slot.host.querySelector<HTMLElement>('[data-testid="bot-queue-sheet"]')!;
    const titleNode = [...sheet.querySelectorAll("span")].find(
      (element) => element.textContent === entry.lane.targetTitle,
    );
    expect(titleNode, entry.lane.targetTitle).toBeDefined();
    expect(laneDotIn(titleNode!.parentElement!), entry.copy).toContain(entry.dot);
    slot.dispose();
  }
});

it("keeps the dock dot and copy aligned on a failed lane over a running one", () => {
  mocks.overview = overviewWith(
    [],
    [
      laneWithState({ id: "running", title: "Running work", targetStatus: "running" }),
      laneWithState({ id: "failed", title: "Failed work", targetStatus: "failed" }),
    ],
  );
  renderThreadScreen();
  const slot = renderSlot(mocks.threadRoute?.botTab?.composerAccessory);
  const trigger = slot.host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

  expect(slot.host.textContent).toContain("1 task failed");
  expect(slot.host.textContent).not.toContain("lanes running");
  expect(laneDotIn(trigger)).toContain("bg-danger-foreground");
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
