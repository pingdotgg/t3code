import * as NodeModule from "node:module";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  act,
  createElement,
  use,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { Atom, AtomRegistry } from "effect/reactivity";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { AndroidHomeFabLayout } from "../../home/AndroidHomeFab.android";
import { WorkspaceRootScreen } from "./WorkspaceRootScreen.android";
import { HIDDEN_TAB_LIVE_MS, WorkspaceTabPanes } from "./WorkspaceTabPanes";
import { WorkspaceTabsContext } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsComposePosition,
  floatingTabsMetrics,
} from "./floating-workspace-tabs";
import {
  initialWorkspaceTabsState,
  pinnedWorkspaceTabsAtom,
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

  it("a retained slot keeps its own tab after the user switches away, with live search state", () => {
    const registry = AtomRegistry.make();
    const base = Atom.make(initialWorkspaceTabsState());
    const threadsSlot = pinnedWorkspaceTabsAtom(base, "threads");
    using _mount = { [Symbol.dispose]: registry.mount(threadsSlot) };
    const resting = registry.get(threadsSlot);
    let state = workspaceTabsReducer(registry.get(base), { type: "select", tab: "issues" });
    registry.set(base, state);
    // A switch alone must not hand the slot a new state, or the whole retained tab re-renders.
    expect(registry.get(threadsSlot)).toBe(resting);
    state = workspaceTabsReducer(state, { type: "query", query: "crash", tab: "threads" });
    registry.set(base, state);
    expect(registry.get(threadsSlot).selectedTab).toBe("threads");
    expect(registry.get(threadsSlot).tabs.threads.query).toBe("crash");
  });
});

const mocks = vi.hoisted(() => ({
  split: false,
  floating: false,
  keyboardShowing: false,
  state: undefined as WorkspaceTabsState | undefined,
  stateListeners: new Set<() => void>(),
  controls: { dispatch: () => undefined, bottomClearance: 16 },
  homeRenders: 0,
  openWorkspaceTab: (_tab: string) => {},
  startNewTask: () => undefined,
  backListeners: new Set<() => boolean>(),
  /** The root stack as `useAndroidWorkspaceRoot` reports it: Settings is open while it has a route. */
  root: null as {
    readonly key: string;
    readonly settingsRoute: { readonly key: string; readonly name: string } | undefined;
    readonly settingsPage: string | null;
  } | null,
  settingsList: [] as string[],
  renderedViews: [] as Array<{
    readonly className?: string;
    readonly style: Record<string, unknown>;
  }>,
  renderedPressables: [] as Array<{
    readonly accessibilityLabel?: string;
    readonly style: Record<string, unknown>;
  }>,
}));

// The app's provider keeps `gt` stable; without one it changes on every render.
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const { useRef } = await import("react");
  return { ...gt, useGT: () => useRef(gt.useGT()).current };
});
function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((entry) => flattenStyle(entry)));
  }
  return typeof style === "object" ? { ...(style as Record<string, unknown>) } : {};
}

vi.mock("../../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floating,
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 16 },
    themeVariables: {
      "--color-primary": "#1b4ed8",
      "--color-primary-foreground": "#ffffff",
    },
  }),
}));
vi.mock("../../keyboard/useSoftKeyboardShowing", () => ({
  useSoftKeyboardShowing: () => mocks.keyboardShowing,
}));
vi.mock("@expo/ui/jetpack-compose", () => {
  const Slot = ({ children }: { readonly children?: ReactNode }) =>
    createElement("div", null, children);
  return {
    Box: Slot,
    ExtendedFloatingActionButton: Object.assign(Slot, { Icon: Slot, Text: Slot }),
    Icon: () => null,
    Text: Slot,
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  defaultMinSize: () => null,
  fillMaxWidth: () => null,
  height: () => null,
  onSizeChanged: () => null,
  size: () => null,
}));
vi.mock("../../../components/ui/NativeThemeHost.android", () => ({
  NativeThemeHost: ({ children }: { readonly children?: ReactNode }) =>
    createElement("div", null, children),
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
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: () => undefined },
  Pressable: (props: {
    readonly accessibilityLabel?: string;
    readonly style?: unknown;
    readonly children?: ReactNode;
  }) => {
    mocks.renderedPressables.push({
      accessibilityLabel: props.accessibilityLabel,
      style: flattenStyle(props.style),
    });
    return createElement("button", null, props.children);
  },
  StyleSheet: { absoluteFill: {}, create: <T>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
  View: (props: {
    readonly className?: string;
    readonly style?: unknown;
    readonly children?: ReactNode;
  }) => {
    mocks.renderedViews.push({
      className: props.className,
      style: flattenStyle(props.style),
    });
    return createElement("div", null, props.children);
  },
}));
// Like the app's memoized layout, a new value only when the split changes.
const layouts = { true: { usesSplitView: true }, false: { usesSplitView: false } } as const;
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
    layout: layouts[`${mocks.split}`],
    startNewTask: mocks.startNewTask,
  }),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => undefined }),
}));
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
    useWorkspaceTabControls: () => useContext(Context) ?? mocks.controls,
    useWorkspaceTabsSelector: <A>(select: (state: WorkspaceTabsState) => A) => {
      const state = useSyncExternalStore(
        (onChange) => {
          mocks.stateListeners.add(onChange);
          return () => mocks.stateListeners.delete(onChange);
        },
        () => mocks.state,
      );
      return state ? select(state) : undefined;
    },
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
  useAndroidControlSizing: () => ({ fabClearance: 64, iconSize: 24, scale: 1, fabSize: 56 }),
}));
vi.mock("../../home/HomeRouteScreen", async () => {
  const { WorkspaceTabsContext } = await import("./WorkspaceTabsContext");
  return {
    HomeRouteScreen: function HomeProbe() {
      use(WorkspaceTabsContext);
      mocks.homeRenders += 1;
      return null;
    },
  };
});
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
vi.mock("./AndroidWorkspaceTabsProvider", () => ({
  useAndroidWorkspaceRoot: () =>
    useSyncExternalStore(
      (onChange) => {
        mocks.stateListeners.add(onChange);
        return () => mocks.stateListeners.delete(onChange);
      },
      () => mocks.root,
    ),
}));
vi.mock("./WorkspaceSettingsPane.android", () => ({
  WorkspaceSettingsPane: function SettingsListProbe() {
    useEffect(() => {
      mocks.settingsList.push("mount");
      return () => {
        mocks.settingsList.push("unmount");
      };
    }, []);
    return null;
  },
}));

function setup(split: boolean, floating: boolean, state = selected("usage")) {
  mocks.split = split;
  mocks.floating = floating;
  mocks.keyboardShowing = false;
  mocks.state = state;
  mocks.root = null;
  mocks.settingsList = [];
  mocks.openWorkspaceTab = () => undefined;
  mocks.backListeners.clear();
  mocks.renderedViews.length = 0;
  mocks.renderedPressables.length = 0;
  const nodeRequire = NodeModule.createRequire(import.meta.url);
  const previousXmlExtension = nodeRequire.extensions[".xml"];
  nodeRequire.extensions[".xml"] = (module) => {
    module.exports = 1;
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return {
    [Symbol.dispose]: () => {
      if (previousXmlExtension) {
        nodeRequire.extensions[".xml"] = previousXmlExtension;
      } else {
        delete nodeRequire.extensions[".xml"];
      }
      vi.unstubAllGlobals();
    },
  };
}

function selected(tab: WorkspaceTab) {
  return workspaceTabsReducer(initialWorkspaceTabsState(), { type: "select", tab });
}

/** Android calls the newest listener first and stops at the first that handles Back. */
function pressBack() {
  return [...mocks.backListeners].reverse().some((listener) => listener());
}

it("switching tabs does not re-render the Threads list the user left", async () => {
  using _actEnvironment = setup(false, false, selected("threads"));
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));
  const homeRenders = mocks.homeRenders;
  expect(homeRenders).toBeGreaterThan(0);

  for (const tab of ["usage", "pullRequests", "usage"] as const) {
    await act(async () => {
      mocks.state = selected(tab);
      for (const listener of mocks.stateListeners) listener();
    });
  }
  expect(mocks.homeRenders).toBe(homeRenders);
});

/** A tab press as the Android root stack applies it: Settings is a route, the others are tabs. */
function press(tab: WorkspaceTab | "settings", settingsKey = "Settings-1") {
  return act(async () => {
    mocks.root = {
      key: "root",
      settingsRoute: tab === "settings" ? { key: settingsKey, name: "Settings" } : undefined,
      settingsPage: null,
    };
    if (tab !== "settings") mocks.state = selected(tab);
    for (const listener of mocks.stateListeners) listener();
  });
}

it("keeps the Settings list mounted across tab switches without re-rendering Threads", async () => {
  using _actEnvironment = setup(false, false, selected("threads"));
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));
  const homeRenders = mocks.homeRenders;

  await press("settings");
  await press("pullRequests");
  // A link into Settings puts a new Settings route under its page.
  await press("settings", "Settings-2");
  await press("threads");
  await press("settings");

  expect(mocks.settingsList).toEqual(["mount"]);
  expect(mocks.homeRenders).toBe(homeRenders);
});

it("leaves Settings to the root stack when the window has columns", async () => {
  using _actEnvironment = setup(true, false, selected("threads"));
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));

  await press("settings");
  expect(mocks.settingsList).toEqual([]);
});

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

it("a hidden tab other than home freezes after a while and keeps its state", async () => {
  using _actEnvironment = setup(false, false);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const live = new Set<string>();
  function Pane(props: { readonly tab: string }) {
    const [taps, setTaps] = useState(0);
    useEffect(() => {
      live.add(props.tab);
      return () => {
        live.delete(props.tab);
      };
    }, [props.tab]);
    return createElement(
      "button",
      { id: props.tab, onClick: () => setTaps(taps + 1) },
      `${props.tab} ${taps}`,
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const show = (selected: string) =>
    act(async () =>
      root.render(
        createElement(WorkspaceTabPanes, {
          tabs: ["threads", "usage"],
          selected,
          home: "threads",
          renderTab: (tab: string) => createElement(Pane, { tab }),
        }),
      ),
    );

  await show("usage");
  await act(async () => container.querySelector<HTMLButtonElement>("#usage")!.click());
  await show("threads");
  await act(async () => vi.advanceTimersByTime(HIDDEN_TAB_LIVE_MS - 1));
  expect([...live]).toEqual(["usage", "threads"]);

  await act(async () => vi.advanceTimersByTime(1));
  expect([...live]).toEqual(["threads"]);

  await show("usage");
  expect([...live].sort()).toEqual(["threads", "usage"]);
  expect(container.querySelector("#usage")?.textContent).toBe("usage 1");

  await act(async () => vi.advanceTimersByTime(HIDDEN_TAB_LIVE_MS * 2));
  expect([...live].sort()).toEqual(["threads", "usage"]);
});

it("aligns split-view floating compose FAB with listPaneWidth and avoids doubling bottomClearance when nested disabled", async () => {
  using _actEnvironment = setup(true, true, selected("usage"));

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
  const fabContainer = mocks.renderedViews.find((view) => view.className === "absolute");
  expect(fabContainer?.style).toEqual({
    ...expectedPosition,
    left: 0,
    width: paneWidth - FLOATING_TABS.edge,
    bottom: 24 + FLOATING_TABS.bottom,
    height: expectedMetrics.height,
  });
  expect(fabContainer?.style.right).toBeUndefined();
  expect(mocks.renderedPressables).toContainEqual(
    expect.objectContaining({
      accessibilityLabel: "New thread",
      style: expect.objectContaining({ right: 0, width: expectedMetrics.height }),
    }),
  );
  // Narrow split panes still keep enough outer width for the unscaled 56dp native FAB.
  expect(floatingTabsComposePosition(24, 48, 60)).toEqual({
    left: 0,
    width: 56,
    bottom: 24 + FLOATING_TABS.bottom,
  });
  expect(observedClearance).toBe(expectedClearance);
  expect(observedBottomInset).toBe(expectedClearance);
});

it("hides the Android compose FAB while the soft keyboard is visible without dropping bottom clearance", async () => {
  using _actEnvironment = setup(true, true, selected("usage"));
  mocks.keyboardShowing = true;

  const paneWidth = 300;
  const expectedBarWidth = floatingTabsBarWidth(paneWidth, 0);
  const expectedMetrics = floatingTabsMetrics(4, 1, 56, expectedBarWidth);
  const expectedClearance = 24 + FLOATING_TABS.bottom + FLOATING_TABS.edge + expectedMetrics.height;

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
        createElement(Probe),
      ),
    ),
  );

  expect(mocks.renderedViews.find((view) => view.className === "absolute")).toBeUndefined();
  expect(mocks.renderedPressables).toHaveLength(0);
  expect(observedClearance).toBe(expectedClearance);
  expect(observedBottomInset).toBe(expectedClearance);
});
