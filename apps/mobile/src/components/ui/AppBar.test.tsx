import { act, createContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const header = vi.hoisted(() => ({
  options: {} as Record<string, unknown>,
  deviceType: "phone" as "phone" | "duo-folded",
  nativeColumns: false,
  renderedMenus: [] as Array<{ readonly title: string; readonly items: ReadonlyArray<unknown> }>,
  renderedPills: [] as Array<{ readonly label: string }>,
}));

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("gt-react-native", () => ({
  useGT: () => (text: unknown) => String(text),
  useLocale: () => "en",
  useMessages: () => (message: string) => message,
}));
vi.mock("@react-navigation/native", () => ({
  NavigationContext: createContext(undefined),
  NavigationRouteContext: createContext(undefined),
}));
// Like React Navigation's setOptions, each write merges over the screen's earlier options.
vi.mock("../../native/StackHeader", () => ({
  NativeStackScreenOptions: (props: { readonly options: Record<string, unknown> }) => {
    header.options = { ...header.options, ...props.options };
    return null;
  },
  useScreenOptionsWriter: () => null,
}));
vi.mock("./Toolbar", () => {
  const Toolbar = (props: { readonly children?: ReactNode }) => props.children;
  return { Toolbar: Object.assign(Toolbar, { Button: () => null, Custom: () => null }) };
});
vi.mock("./AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("./nativeHeaderMenu.ios", () => ({
  createNativeHeaderMenu: (menu: {
    readonly title: string;
    readonly items: ReadonlyArray<unknown>;
  }) => {
    header.renderedMenus.push(menu);
    return null;
  },
  createNativeHeaderPillMenu: (pill: { readonly label: string }) => {
    header.renderedPills.push(pill);
    return null;
  },
}));
vi.mock("./ScreenHeaderButton", () => ({ ScreenHeaderButton: () => null }));
vi.mock("./useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => header.nativeColumns,
}));
vi.mock("../../native/native-layout-metrics", () => ({ useDeviceType: () => header.deviceType }));
vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));
vi.mock("../../features/layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/layout/inspector-bar-store", () => ({
  InspectorCloseContext: createContext(null),
}));
vi.mock("../../features/layout/native-mail-search-toolbar", () => ({
  createNativeMailSearchToolbarItem: () => null,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED: false,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar";

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  header.options = {};
  header.deviceType = "phone";
  header.nativeColumns = false;
  header.renderedMenus = [];
  header.renderedPills = [];
});

it("turns swipe-back on again when a guarded form has nothing left to lose", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const appBarRoot = createRoot(document.createElement("div"));
  root = appBarRoot;
  const render = (guardBack: boolean) =>
    act(() =>
      appBarRoot.render(<AppBar title="Edit task" onBack={() => {}} guardBack={guardBack} />),
    );

  render(true);
  expect(header.options).toMatchObject({ gestureEnabled: false, headerBackVisible: false });

  render(false);
  expect(header.options).toMatchObject({ gestureEnabled: true, headerBackVisible: true });
});

it("renders pillMenu directly on phone and folds it into More actions on Duo", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const appBarRoot = createRoot(document.createElement("div"));
  root = appBarRoot;
  const pillMenu = {
    title: "Switch Bot machine",
    label: "GM5pro",
    accessibilityLabel: "Switch Bot machine, GM5pro",
    dotTone: "working" as const,
    items: [{ id: "env:a", title: "GM5pro", selected: true, onPress: () => {} }],
  };
  const actions = [
    { accessibilityLabel: "Mission panel", icon: "sidebar.right" as const, onPress: () => {} },
  ];

  act(() => appBarRoot.render(<AppBar title="Bot" pillMenu={pillMenu} actions={actions} />));
  expect(header.renderedPills.map((pill) => pill.label)).toEqual(["GM5pro"]);
  expect(header.renderedMenus).toEqual([]);

  header.renderedPills = [];
  header.renderedMenus = [];
  header.deviceType = "duo-folded";
  header.nativeColumns = true;
  act(() => appBarRoot.render(<AppBar title="Bot" pillMenu={pillMenu} actions={actions} />));
  expect(header.renderedPills).toEqual([]);
  expect(header.renderedMenus).toHaveLength(1);
  expect(header.renderedMenus[0]?.items[0]).toMatchObject({
    id: "pill:Switch Bot machine",
    title: "GM5pro",
    icon: "server.rack",
  });
});
