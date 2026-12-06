import { describe, expect, it, vi } from "vite-plus/test";
import { act, createElement, useContext, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { AndroidHomeFabLayout } from "../../home/AndroidHomeFab.android";
import { WorkspaceRootScreen } from "./WorkspaceRootScreen.android";
import { WorkspaceTabsContext } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsComposePosition,
  floatingTabsMetrics,
} from "./floating-workspace-tabs";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  type WorkspaceTab,
  type WorkspaceTabsState,
} from "./workspace-tabs-state";

describe("workspace root navigation", () => {
  it("retains separate queries and positions across tabs, and cancels only the current search", () => {
    let state = initialWorkspaceTabsState();
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 640 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "keyboard" });
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 160 });
    state = workspaceTabsReducer(state, { type: "expand" });
    state = workspaceTabsReducer(state, { type: "select", tab: "pullRequests" });
    expect(state.tabs.pullRequests.query).toBe("");
    state = workspaceTabsReducer(state, { type: "scroll", tab: "pullRequests", offset: 240 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "navigation" });
    state = workspaceTabsReducer(state, { type: "select", tab: "threads" });
    expect(state.tabs.threads).toMatchObject({
      query: "keyboard",
      scrollOffset: 160,
      searchMode: "expanded",
    });
    state = workspaceTabsReducer(state, { type: "cancel" });
    expect(state.tabs.threads).toMatchObject({
      query: "",
      scrollOffset: 640,
      searchMode: "resting",
    });
    expect(state.tabs.pullRequests).toMatchObject({
      query: "navigation",
      scrollOffset: 240,
      searchMode: "active",
    });
  });
});

const mocks = vi.hoisted(() => ({
  split: false,
  floating: false,
  state: undefined as WorkspaceTabsState | undefined,
  openWorkspaceTab: (_tab: string) => {},
  backListeners: new Set<() => boolean>(),
  lastFabProps: null as null | { readonly size: number; readonly style: Record<string, number> },
}));

vi.mock("../../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floating,
  useAppearancePreferences: () => ({ appearance: { baseFontSize: "default" } }),
}));
vi.mock("../../../components/ScrollComposeButton.android", () => ({
  ScrollComposeButton: (props: {
    readonly size: number;
    readonly style: Record<string, number>;
  }) => {
    mocks.lastFabProps = { size: props.size, style: props.style };
    return null;
  },
}));
vi.mock("../../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: { hasConnections: true } }),
}));
vi.mock("react-native", () => ({
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      mocks.backListeners.add(listener);
      return { remove: () => mocks.backListeners.delete(listener) };
    },
  },
  Keyboard: { dismiss: () => undefined },
  StyleSheet: { absoluteFill: {}, create: <T>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react-native-safe-area-context", async () => {
  const { createContext, useContext } = await import("react");
  const Context = createContext({ top: 0, right: 0, bottom: 24, left: 0 });
  return {
    SafeAreaInsetsContext: Context,
    useSafeAreaInsets: () => useContext(Context),
  };
});
vi.mock("../AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: mocks.split },
    startNewTask: () => undefined,
  }),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ openWorkspaceTab: mocks.openWorkspaceTab }),
}));
vi.mock("./navigation-tabs", () => ({
  useEnabledNavigationTabs: () => ["threads", "pullRequests", "usage"],
}));
vi.mock("./WorkspaceTabsContext", async () => {
  const { createContext, useContext } = await import("react");
  const Context = createContext<{
    readonly dispatch: () => undefined;
    readonly bottomClearance?: number;
  } | null>(null);
  return {
    WorkspaceTabsContext: Context,
    useWorkspaceTabs: () => ({ state: mocks.state, dispatch: () => undefined }),
    useWorkspaceTabControls: () =>
      useContext(Context) ?? { dispatch: () => undefined, bottomClearance: 16 },
    useWorkspaceTabsSelector: <A>(select: (state: WorkspaceTabsState) => A) =>
      mocks.state ? select(mocks.state) : undefined,
  };
});
vi.mock("./WorkspaceExtraTab", () => ({
  WorkspaceExtraTab: function UsageProbe() {
    const [tab, setTab] = useState("Limits");
    return createElement("button", { onClick: () => setTab("Usage") }, tab);
  },
}));
vi.mock("../../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../WorkspaceEmptyDetail", () => ({ WorkspaceEmptyDetail: () => null }));
vi.mock("../../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 64, scale: 1, fabSize: 56 }),
}));
vi.mock("../../home/HomeRouteScreen", () => ({ HomeRouteScreen: () => null }));
vi.mock("../../pull-requests/PullRequestFilterMenuContext", () => ({
  PullRequestFilterMenuProvider: ({ children }: { children: ReactNode }) =>
    createElement("div", null, children),
}));
vi.mock("../../pull-requests/PullRequestsScreen", () => ({ PullRequestsScreen: () => null }));
vi.mock("../../issues/IssuesScreen", () => ({ IssuesScreen: () => null }));
vi.mock("./ListSearchToolbar.android", () => ({ ListSearchToolbar: () => null }));
vi.mock("./AndroidWorkspaceNavigation", () => ({
  AndroidWorkspaceNavigation: () => null,
  FloatingWorkspaceTabs: () => null,
}));
vi.mock("./WorkspaceNoTabs", () => ({ WorkspaceNoTabs: () => null }));
vi.mock("../../../components/ui/Pane", () => ({ usePaneRole: () => "screen" }));
vi.mock("./AndroidWorkspaceSidebar.android", () => ({ AndroidWorkspaceSidebar: () => null }));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children: ReactNode }) => children,
}));

function setup(split: boolean, floating: boolean, state = selected("usage")) {
  mocks.split = split;
  mocks.floating = floating;
  mocks.state = state;
  mocks.openWorkspaceTab = () => undefined;
  mocks.backListeners.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

function selected(tab: WorkspaceTab) {
  return workspaceTabsReducer(initialWorkspaceTabsState(), { type: "select", tab });
}

/** Android calls the newest listener first and stops at the first that handles Back. */
function pressBack() {
  return [...mocks.backListeners].reverse().some((listener) => listener());
}

it("Back from the Pulls tab returns to Threads instead of leaving the app", async () => {
  using _actEnvironment = setup(false, false, selected("pullRequests"));
  const opened: string[] = [];
  mocks.openWorkspaceTab = (tab) => opened.push(tab);
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));

  expect(pressBack()).toBe(true);
  expect(opened).toEqual(["threads"]);
});

it("aligns split-view floating compose FAB with listPaneWidth and avoids doubling bottomClearance when nested disabled", async () => {
  using _actEnvironment = setup(true, true, selected("usage"));
  mocks.lastFabProps = null;

  const paneWidth = 300;
  const expectedBarWidth = floatingTabsBarWidth(paneWidth, 0);
  const expectedMetrics = floatingTabsMetrics(4, 1, 56, expectedBarWidth);
  const expectedPosition = floatingTabsComposePosition(24, expectedMetrics.height, paneWidth);

  let observedClearance: number | undefined;
  let observedBottomInset: number | undefined;
  function Probe() {
    observedClearance = useContext(WorkspaceTabsContext)?.bottomClearance;
    observedBottomInset = useContext(SafeAreaInsetsContext)?.bottom;
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      createElement(
        AndroidHomeFabLayout,
        {
          sidebar: true,
          paneWidth,
          reserveSafeAreaBottom: true,
          onStartNewTask: () => undefined,
        },
        createElement(
          AndroidHomeFabLayout,
          {
            disabled: true,
            reserveSafeAreaBottom: true,
            onStartNewTask: () => undefined,
          },
          createElement(Probe),
        ),
      ),
    ),
  );

  const expectedClearance = 24 + FLOATING_TABS.bottom + FLOATING_TABS.edge + expectedMetrics.height;
  expect(mocks.lastFabProps).toEqual({
    size: expectedMetrics.height,
    style: expectedPosition,
  });
  expect(observedClearance).toBe(expectedClearance);
  expect(observedBottomInset).toBe(expectedClearance);
});
