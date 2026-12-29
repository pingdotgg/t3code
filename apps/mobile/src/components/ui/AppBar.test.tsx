import { act, createContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const header = vi.hoisted(() => ({
  options: {} as Record<string, unknown>,
  visible: false,
  compact: false,
  toggle: vi.fn(),
}));

vi.mock("react-native", () => ({
  Pressable: (props: { children: ReactNode; accessibilityLabel: string; onPress: () => void }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  View: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("./AppText", () => ({ AppText: (props: { children: ReactNode }) => props.children }));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useLocale: () => "en", useMessages: () => gt.mSource };
});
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
  const Toolbar = (props: { children: ReactNode }) => props.children;
  return { Toolbar: Object.assign(Toolbar, { Button: () => null, Custom: Toolbar }) };
});
vi.mock("./AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("./nativeHeaderMenu.ios", () => ({ createNativeHeaderMenu: () => null }));
vi.mock("./ScreenHeaderButton", () => ({
  ScreenHeaderButton: (props: { accessibilityLabel: string }) => (
    <button aria-label={props.accessibilityLabel} />
  ),
}));
vi.mock("./useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({ useDeviceType: () => "phone" }));
vi.mock("../../native/TitleMenuTapArea.ios", () => ({ TitleMenuTapArea: () => null }));
vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));
vi.mock("../../features/layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("./Pane", () => ({ usePaneRole: () => "content" }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { variant: header.compact ? "compact" : "expanded", usesSplitView: !header.compact },
    togglePrimarySidebar: header.toggle,
  }),
  useWorkspacePaneState: () => ({
    sidebarToggleable: !header.compact,
    panes: { primarySidebarVisible: header.visible },
  }),
}));
vi.mock("../../state/threads", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const { makeThreadShellFixture } = await import("../../test-fixtures");
  return {
    environmentThreadShells: {
      quietThreadShellsAtom: Atom.make([makeThreadShellFixture({ hasPendingApprovals: true })]),
      delegatedUnderParentAtom: Atom.make(new Set<string>()),
    },
  };
});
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
  header.visible = false;
  header.compact = false;
  header.toggle.mockClear();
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

it("announces attention on the collapsed sidebar and clears the badge when opened", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const appBarRoot = createRoot(container);
  root = appBarRoot;
  const render = () => act(() => appBarRoot.render(<AppBar title="Thread" />));
  render();
  const button = container.querySelector("button");
  expect(button?.getAttribute("aria-label")).toBe("Show sidebar, Awaiting your attention: 1");
  expect(button?.textContent).toBe("1");
  act(() => button?.click());
  expect(header.toggle).toHaveBeenCalledOnce();
  header.visible = true;
  render();
  expect(container.textContent).toBe("");
  expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Maximize content");
});

it("shows the attention badge on the Back button on compact phones", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  header.compact = true;
  const onBackToList = vi.fn();
  const container = document.createElement("div");
  const appBarRoot = createRoot(container);
  root = appBarRoot;
  act(() => appBarRoot.render(<AppBar title="Thread" onBackToList={onBackToList} />));
  const button = container.querySelector("button");
  expect(button?.getAttribute("aria-label")).toBe("Back, Awaiting your attention: 1");
  expect(button?.textContent).toBe("1");
  act(() => button?.click());
  expect(onBackToList).toHaveBeenCalledOnce();
});
