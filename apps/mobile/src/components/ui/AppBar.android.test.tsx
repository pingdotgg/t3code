import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  usesSplitView: false,
  lastOnBack: undefined as (() => void) | undefined,
}));

vi.mock("../../lib/useUiTranslation", async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode; readonly style?: Record<string, unknown> }) => (
    <div
      data-padding-start={
        props.style?.paddingStart !== undefined ? String(props.style.paddingStart) : undefined
      }
      data-padding-end={
        props.style?.paddingEnd !== undefined ? String(props.style.paddingEnd) : undefined
      }
    >
      {props.children}
    </div>
  ),
  Keyboard: { dismiss: () => {} },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
}));
const useIsFocusedMock = vi.fn<() => boolean>(() => {
  throw new Error("Couldn't find a navigation object.");
});
// React Navigation throws this outside a navigator, as for the Arrange threads sheet.
vi.mock("@react-navigation/native", async () => {
  const React = await import("react");
  return {
    useIsFocused: () => useIsFocusedMock(),
    NavigationContext: React.createContext(undefined),
    NavigationRouteContext: React.createContext(undefined),
  };
});
vi.mock("./AndroidScreenHeader.android", () => ({
  AndroidScreenHeader: (props: { readonly title: string; readonly onBack?: () => void }) => {
    mocks.lastOnBack = props.onBack;
    return <h1>{props.title}</h1>;
  },
  AndroidHeaderMenuButton: (props: { readonly menu: { readonly title: string } }) => (
    <button type="button">{props.menu.title}</button>
  ),
}));
vi.mock("./WorkspaceAppBar.android", () => ({
  useHasWorkspaceAppBar: () => false,
  WorkspaceAppBar: () => null,
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: (props: {
    readonly children?: ReactNode | ((open: () => void) => ReactNode);
  }) => (typeof props.children === "function" ? props.children(() => {}) : props.children),
}));
vi.mock("./ScreenHeaderButton.android", () => ({ ScreenHeaderButton: () => null }));
vi.mock("./SearchField", () => ({ SearchField: () => null }));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: mocks.usesSplitView } }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { NavigationContext, NavigationRouteContext } from "@react-navigation/native";
import { AppBar } from "./AppBar.android";

const roots: Root[] = [];

function render(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

afterEach(() => {
  mocks.usesSplitView = false;
  mocks.lastOnBack = undefined;
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("renders a sheet bar without search outside a navigation container", () => {
  const container = render(<AppBar sheet title="Arrange threads" />);

  expect(container.textContent).toBe("Arrange threads");
});

it("keeps the menu accessible without mounting the hidden screen header during inline search", () => {
  useIsFocusedMock.mockReturnValueOnce(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <AppBar
        title="Archived threads"
        menus={[{ title: "Filter", icon: "ellipsis", items: [] }]}
        search={{
          mode: "inline",
          value: "",
          placeholder: "Search",
          onChangeText: () => {},
        }}
      />,
    ),
  );

  expect(container.querySelector("h1")).toBeNull();
  expect(container.querySelector("button")?.textContent).toBe("Filter");
});

it("keeps Back in split view when Bot is pushed over a Thread", () => {
  mocks.usesSplitView = true;
  const onBackToList = vi.fn();
  const routes = [
    { key: "home-1", name: "Home" },
    { key: "thread-1", name: "Thread" },
    { key: "bot-1", name: "Bot" },
  ];
  render(
    <NavigationContext
      value={
        {
          addListener: () => () => {},
          getState: () => ({ routes }),
        } as never
      }
    >
      <NavigationRouteContext value={routes[2] as never}>
        <AppBar title="Bot" onBackToList={onBackToList} />
      </NavigationRouteContext>
    </NavigationContext>,
  );

  expect(mocks.lastOnBack).toBe(onBackToList);
});

it("keeps menus accessible in non-inline search and pads bare search field sides to 16dp", () => {
  useIsFocusedMock.mockReturnValue(true);
  const nonInline = render(
    <AppBar
      title="Files"
      menus={[{ title: "Options", icon: "ellipsis", items: [] }]}
      search={{
        active: true,
        value: "",
        placeholder: "Search files",
        onChangeText: () => {},
      }}
    />,
  );
  const nonInlineBar = nonInline.firstElementChild as HTMLElement | null;
  expect(nonInline.querySelector("button")?.textContent).toBe("Options");
  expect(nonInlineBar?.getAttribute("data-padding-start")).toBe("4");
  expect(nonInlineBar?.getAttribute("data-padding-end")).toBe("4");

  const bareInline = render(
    <AppBar
      title="Archived threads"
      search={{
        mode: "inline",
        value: "",
        placeholder: "Search",
        onChangeText: () => {},
      }}
    />,
  );
  const bareInlineBar = bareInline.firstElementChild as HTMLElement | null;
  expect(bareInlineBar?.getAttribute("data-padding-start")).toBe("16");
  expect(bareInlineBar?.getAttribute("data-padding-end")).toBe("16");
});
