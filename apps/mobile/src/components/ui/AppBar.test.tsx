import {
  Children,
  Fragment,
  act,
  createContext,
  isValidElement,
  useRef,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { DeviceType } from "../../lib/device-type";
import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

const env = vi.hoisted(() => ({
  headerOptions: {} as Record<string, unknown>,
  deviceType: "phone" as DeviceType,
  nativeMetrics: null as NativeLayoutMetrics | null,
  usesNativeWorkspaceColumns: false,
  keyboardVisible: false,
  keyboardStateCalls: 0,
  nativeMetricsCalls: 0,
  titleMenuCalls: [] as Array<{
    readonly title: string;
    readonly subtitle: string;
    readonly paneWidth: number;
    readonly trailingCount: number;
  }>,
}));

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("react-native-keyboard-controller", () => ({
  // Mirror react-native-keyboard-controller's mount-only selector capture.
  useKeyboardState: (selector?: (state: { readonly isVisible: boolean }) => unknown) => {
    const initialSelectorRef = useRef(selector);
    env.keyboardStateCalls += 1;
    const state = { isVisible: env.keyboardVisible };
    const captured = initialSelectorRef.current;
    return captured ? captured(state) : state;
  },
}));
vi.mock("@t3tools/client-runtime/mobile-thread-title", async () => {
  const actual = await vi.importActual<
    typeof import("@t3tools/client-runtime/mobile-thread-title")
  >("@t3tools/client-runtime/mobile-thread-title");
  return {
    ...actual,
    iosThreadMenuTitle: (
      title: string,
      subtitle: string,
      paneWidth: number,
      trailingCount: number,
    ) => {
      env.titleMenuCalls.push({ title, subtitle, paneWidth, trailingCount });
      return actual.iosThreadMenuTitle(title, subtitle, paneWidth, trailingCount);
    },
  };
});
vi.mock("@react-navigation/native", () => ({
  NavigationContext: createContext(undefined),
  NavigationRouteContext: createContext(undefined),
}));
// Like React Navigation's setOptions, each write merges over the screen's earlier options.
vi.mock("../../native/StackHeader", () => ({
  NativeStackScreenOptions: (props: { readonly options: Record<string, unknown> }) => {
    env.headerOptions = { ...env.headerOptions, ...props.options };
    return null;
  },
  useScreenOptionsWriter: () => null,
}));
vi.mock("../../features/development/perf-probe-hooks", () => ({
  perfProbe: null,
}));
vi.mock("./Toolbar", () => {
  const Toolbar = (props: { readonly placement?: string; readonly children?: ReactNode }) => {
    // Mirror NativeHeaderToolbar.collectToolbarItems: fragments are not traversed as toolbar items.
    Children.forEach(props.children, (child) => {
      if (isValidElement(child) && child.type === Fragment) {
        throw new Error("Toolbar received a Fragment child; NativeHeaderToolbar drops fragments.");
      }
    });
    return props.placement === "right" ? <div data-toolbar="right">{props.children}</div> : null;
  };
  const Button = (props: {
    readonly accessibilityLabel?: string;
    readonly icon?: string;
    readonly tintColor?: string;
    readonly separateBackground?: boolean;
  }) => (
    <button
      data-kind="button"
      data-label={props.accessibilityLabel ?? ""}
      data-icon={props.icon ?? ""}
      data-tint={props.tintColor ?? ""}
      data-separate={String(Boolean(props.separateBackground))}
    />
  );
  const MenuAction = (props: {
    readonly children?: ReactNode;
    readonly subtitle?: string;
    readonly icon?: string;
  }) => (
    <div data-kind="menu-action" data-subtitle={props.subtitle ?? ""} data-icon={props.icon ?? ""}>
      {props.children}
    </div>
  );
  const Menu = Object.assign(
    (props: {
      readonly title?: string;
      readonly accessibilityLabel?: string;
      readonly icon?: string;
      readonly tintColor?: string;
      readonly separateBackground?: boolean;
      readonly children?: ReactNode;
    }) => (
      <div
        data-kind="menu"
        data-title={props.title ?? ""}
        data-label={props.accessibilityLabel ?? ""}
        data-icon={props.icon ?? ""}
        data-tint={props.tintColor ?? ""}
        data-separate={String(Boolean(props.separateBackground))}
      >
        {props.children}
      </div>
    ),
    { Action: MenuAction },
  );
  const Label = (props: { readonly children?: ReactNode }) => (
    <div data-kind="menu-label">{props.children}</div>
  );
  const Custom = (props: { readonly children?: ReactNode }) => (
    <div data-kind="custom">{props.children}</div>
  );
  return {
    Toolbar: Object.assign(Toolbar, {
      Button,
      Custom,
      Label,
      Menu,
      MenuAction,
      SearchBarSlot: () => null,
      Spacer: () => null,
    }),
  };
});
vi.mock("./AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("./useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => env.usesNativeWorkspaceColumns,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => env.deviceType,
  useNativeLayoutMetrics: () => {
    env.nativeMetricsCalls += 1;
    return env.nativeMetrics;
  },
}));
vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));
vi.mock("../../features/layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/layout/inspector-bar-store", async () => {
  const { createContext: reactCreateContext } =
    await vi.importActual<typeof import("react")>("react");
  return {
    InspectorCloseContext: reactCreateContext<(() => void) | null>(null),
  };
});
vi.mock("../../features/layout/native-mail-search-toolbar", () => ({
  createNativeMailSearchToolbarItem: () => null,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED: false,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { InspectorCloseContext } from "../../features/layout/inspector-bar-store";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root!.render(node));
  return container;
}

function trailingChildren(host: HTMLElement) {
  const toolbar = host.querySelector('[data-toolbar="right"]');
  return toolbar ? Array.from(toolbar.children) : [];
}

function makeMetrics(width: number, height: number): NativeLayoutMetrics {
  return {
    width,
    height,
    hasHinge: true,
    horizontalSizeClass: width >= 600 ? "regular" : "compact",
    verticalBarEdge: "right",
    safeArea: { top: 0, bottom: 0, left: 0, right: 0 },
    reservedRegions: [],
  };
}

const filesAction: AppBarAction = {
  accessibilityLabel: "Open files",
  icon: "folder",
  separateBackground: false,
  onPress: () => {},
};

const gitMenu: AppBarMenu = {
  title: "Git",
  icon: "arrow.branch",
  separateBackground: false,
  items: [{ id: "commit", title: "Commit", onPress: () => {} }],
};

const pinnedSideChatAction: AppBarAction = {
  id: "side-chats",
  title: "Side chats",
  subtitle: "Fix mobile build · Needs approval",
  accessibilityLabel: "1 side chat, needs approval",
  icon: "bubble.left.and.bubble.right",
  tintColor: "#f59e0b",
  separateBackground: true,
  pinOutsideDuoMore: true,
  onPress: () => {},
};

const pinnedSideChatMenu: AppBarMenu = {
  title: "Side chats",
  accessibilityLabel: "2 side chats, needs approval",
  icon: "bubble.left.and.bubble.right",
  tintColor: "#f59e0b",
  separateBackground: true,
  pinOutsideDuoMore: true,
  items: [
    { id: "sc-1", title: "Fix mobile build", subtitle: "Needs approval", onPress: () => {} },
    { id: "sc-2", title: "Review layout", onPress: () => {} },
  ],
};

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  env.headerOptions = {};
  env.deviceType = "phone";
  env.nativeMetrics = null;
  env.usesNativeWorkspaceColumns = false;
  env.keyboardVisible = false;
  env.keyboardStateCalls = 0;
  env.nativeMetricsCalls = 0;
  env.titleMenuCalls = [];
});

it("turns swipe-back on again when a guarded form has nothing left to lose", () => {
  const render = (guardBack: boolean) =>
    mount(<AppBar title="Edit task" onBack={() => {}} guardBack={guardBack} />);

  render(true);
  expect(env.headerOptions).toMatchObject({ gestureEnabled: false, headerBackVisible: false });

  render(false);
  expect(env.headerOptions).toMatchObject({ gestureEnabled: true, headerBackVisible: true });
});

it("keeps pinned Side chats below More actions on folded Duo when keyboard is closed", () => {
  env.usesNativeWorkspaceColumns = true;
  env.deviceType = "duo-folded";
  env.nativeMetrics = makeMetrics(390, 520);
  env.keyboardVisible = false;

  const host = mount(
    <AppBar
      title="Parent thread"
      actions={[filesAction, pinnedSideChatAction]}
      menus={[gitMenu]}
    />,
  );

  const items = trailingChildren(host);
  expect(items).toHaveLength(2);
  // Lower trailing index sits directly below higher trailing index on the Duo vertical rail.
  expect(items[0]?.getAttribute("data-kind")).toBe("button");
  expect(items[0]?.getAttribute("data-label")).toBe("1 side chat, needs approval");
  expect(items[0]?.getAttribute("data-tint")).toBe("#f59e0b");
  expect(items[1]?.getAttribute("data-kind")).toBe("menu");
  expect(items[1]?.getAttribute("data-title")).toBe("More actions");
  const moreActionLabels = Array.from(items[1]?.children ?? []).map(
    (child) => child.getAttribute("data-title") || child.textContent,
  );
  expect(moreActionLabels).toEqual(["Open files", "Git"]);
});

it("folds pinned Side chats into More actions while keyboard is open on folded Duo and restores on dismiss", () => {
  env.usesNativeWorkspaceColumns = true;
  env.deviceType = "duo-folded";
  env.nativeMetrics = makeMetrics(390, 520);
  env.keyboardVisible = true;

  const renderBar = () =>
    mount(
      <AppBar
        title="Parent thread"
        actions={[filesAction, pinnedSideChatAction]}
        menus={[gitMenu]}
      />,
    );

  const host = renderBar();
  const openItems = trailingChildren(host);
  expect(openItems).toHaveLength(1);
  expect(openItems[0]?.getAttribute("data-kind")).toBe("menu");
  expect(openItems[0]?.getAttribute("data-title")).toBe("More actions");
  const foldedActionRows = Array.from(openItems[0]?.children ?? []);
  expect(foldedActionRows[0]?.getAttribute("data-kind")).toBe("menu-action");
  expect(foldedActionRows[0]?.textContent).toBe("Side chats");
  expect(foldedActionRows[0]?.getAttribute("data-subtitle")).toBe(
    "Fix mobile build · Needs approval",
  );

  env.keyboardVisible = false;
  renderBar();
  const dismissedItems = trailingChildren(host);
  expect(dismissedItems).toHaveLength(2);
  expect(dismissedItems[0]?.getAttribute("data-label")).toBe("1 side chat, needs approval");
  expect(dismissedItems[1]?.getAttribute("data-title")).toBe("More actions");
});

it("keeps pinned Side chats outside More actions on unfolded Duo portrait even when keyboard is open, and folds in unfolded landscape", () => {
  env.usesNativeWorkspaceColumns = true;
  env.deviceType = "duo-unfolded";
  env.nativeMetrics = makeMetrics(680, 920);
  env.keyboardVisible = true;

  const renderBar = () =>
    mount(
      <AppBar
        title="Parent thread"
        actions={[filesAction]}
        menus={[gitMenu, pinnedSideChatMenu]}
      />,
    );

  const host = renderBar();
  const portraitItems = trailingChildren(host);
  expect(portraitItems).toHaveLength(2);
  expect(portraitItems[0]?.getAttribute("data-kind")).toBe("menu");
  expect(portraitItems[0]?.getAttribute("data-title")).toBe("Side chats");
  expect(portraitItems[0]?.getAttribute("data-label")).toBe("2 side chats, needs approval");
  expect(portraitItems[1]?.getAttribute("data-title")).toBe("More actions");

  env.nativeMetrics = makeMetrics(920, 680);
  renderBar();
  const landscapeItems = trailingChildren(host);
  expect(landscapeItems).toHaveLength(1);
  expect(landscapeItems[0]?.getAttribute("data-title")).toBe("More actions");
  const foldedMenuChildren = Array.from(landscapeItems[0]?.children ?? []);
  expect(foldedMenuChildren[0]?.getAttribute("data-kind")).toBe("menu");
  expect(foldedMenuChildren[0]?.getAttribute("data-title")).toBe("Side chats");
  expect(Array.from(foldedMenuChildren[0]?.children ?? []).map((el) => el.textContent)).toEqual([
    "Fix mobile build",
    "Review layout",
  ]);
  expect(
    foldedMenuChildren.slice(1).map((el) => el.getAttribute("data-title") || el.textContent),
  ).toEqual(["Open files", "Git"]);
});

it("does not wrap 0 or 1 collapsible tool in More actions on Duo when keyboard is closed, and folds 1 tool plus pinned Side chats when keyboard opens", () => {
  env.usesNativeWorkspaceColumns = true;
  env.deviceType = "duo-folded";
  env.nativeMetrics = makeMetrics(390, 520);
  env.keyboardVisible = false;

  const host = mount(<AppBar title="Parent thread" actions={[pinnedSideChatAction]} menus={[]} />);
  expect(trailingChildren(host).map((el) => el.getAttribute("data-label"))).toEqual([
    "1 side chat, needs approval",
  ]);
  expect(
    trailingChildren(host).some((el) => el.getAttribute("data-title") === "More actions"),
  ).toBe(false);

  const renderSingleToolWithSideChat = () =>
    mount(
      <AppBar title="Parent thread" actions={[filesAction, pinnedSideChatAction]} menus={[]} />,
    );
  renderSingleToolWithSideChat();

  const items = trailingChildren(host);
  expect(items).toHaveLength(2);
  expect(items.map((el) => el.getAttribute("data-label"))).toEqual([
    "1 side chat, needs approval",
    "Open files",
  ]);
  expect(items.some((el) => el.getAttribute("data-title") === "More actions")).toBe(false);

  env.keyboardVisible = true;
  renderSingleToolWithSideChat();
  const keyboardOpenItems = trailingChildren(host);
  expect(keyboardOpenItems).toHaveLength(1);
  expect(keyboardOpenItems[0]?.getAttribute("data-title")).toBe("More actions");
  expect(Array.from(keyboardOpenItems[0]?.children ?? []).map((el) => el.textContent)).toEqual([
    "Side chats",
    "Open files",
  ]);
});

it("does not group trailing tools inside an inspector column on Duo", () => {
  env.usesNativeWorkspaceColumns = true;
  env.deviceType = "duo-folded";
  env.nativeMetrics = makeMetrics(390, 520);

  const host = mount(
    <InspectorCloseContext value={() => {}}>
      <AppBar title="Files" actions={[filesAction]} menus={[gitMenu]} />
    </InspectorCloseContext>,
  );

  const items = trailingChildren(host);
  expect(items.map((el) => el.getAttribute("data-label"))).toEqual([
    "Open files",
    "Git",
    "Close inspector",
  ]);
  expect(items.some((el) => el.getAttribute("data-title") === "More actions")).toBe(false);
});

it("renders pinned Side chats action and menu in the same pre-tool-group slot on standard iPhone", () => {
  env.deviceType = "phone";
  const titleMenu = {
    paneWidth: 390,
    items: [{ id: "pin", title: "Pin", onPress: () => {} }],
  };

  const host = mount(
    <AppBar
      title="Parent thread"
      subtitle="main"
      titleMenu={titleMenu}
      actions={[filesAction, pinnedSideChatAction]}
      menus={[gitMenu]}
    />,
  );

  const actionItems = trailingChildren(host);
  // UIKit lays rightBarButtonItems out trailing-edge inward, so the higher index sits left of
  // (before) workspace tools on horizontal iPhone/iPad headers.
  expect(actionItems.map((el) => el.getAttribute("data-label"))).toEqual([
    "Open files",
    "Git",
    "1 side chat, needs approval",
  ]);
  expect(actionItems[0]?.getAttribute("data-separate")).toBe("false");
  expect(actionItems[2]?.getAttribute("data-kind")).toBe("button");
  expect(actionItems[2]?.getAttribute("data-tint")).toBe("#f59e0b");
  expect(actionItems[2]?.getAttribute("data-separate")).toBe("true");
  expect(env.titleMenuCalls.at(-1)?.trailingCount).toBe(3);

  mount(
    <AppBar
      title="Parent thread"
      subtitle="main"
      titleMenu={titleMenu}
      actions={[filesAction]}
      menus={[gitMenu, pinnedSideChatMenu]}
    />,
  );

  const menuItems = trailingChildren(host);
  expect(menuItems.map((el) => el.getAttribute("data-label"))).toEqual([
    "Open files",
    "Git",
    "2 side chats, needs approval",
  ]);
  expect(menuItems[2]?.getAttribute("data-kind")).toBe("menu");
  expect(menuItems[2]?.getAttribute("data-title")).toBe("Side chats");
  expect(menuItems[2]?.getAttribute("data-tint")).toBe("#f59e0b");
  expect(menuItems[2]?.getAttribute("data-separate")).toBe("true");
  expect(env.titleMenuCalls.at(-1)?.trailingCount).toBe(3);
  expect(env.keyboardStateCalls).toBe(0);
  expect(env.nativeMetricsCalls).toBe(0);
});
