import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: (props: {
    readonly children?: ReactNode;
    readonly onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) => <div>{props.children}</div>,
  Keyboard: { dismiss: () => {} },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
}));
const useIsFocusedMock = vi.fn<() => boolean>(() => {
  throw new Error("Couldn't find a navigation object.");
});
// React Navigation throws this outside a navigator, as for the Arrange threads sheet.
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => useIsFocusedMock(),
}));
vi.mock("@expo/ui/jetpack-compose", () => {
  const ComposeButton = (props: {
    readonly onClick?: () => void;
    readonly enabled?: boolean;
    readonly modifiers?: ReadonlyArray<{ readonly contentDescription?: string }>;
  }) => {
    const label = props.modifiers?.find(
      (modifier) => modifier?.contentDescription,
    )?.contentDescription;
    return <button aria-label={label} disabled={props.enabled === false} onClick={props.onClick} />;
  };
  return {
    Column: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
    Text: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
    RNHostView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
    IconButton: ComposeButton,
    FilledIconButton: ComposeButton,
    FilledTonalIconButton: ComposeButton,
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  size: () => ({}),
  semantics: (props: { readonly contentDescription?: string }) => props,
}));
vi.mock("./NativeAppBar.android", () => ({
  NativeAppBar: (props: {
    readonly title: ReactElement;
    readonly navigationIcon?: ReactElement;
    readonly actions?: ReactElement;
  }) => (
    <header>
      {props.navigationIcon}
      <h1>{props.title}</h1>
      <div data-testid="android-header-actions">{props.actions}</div>
    </header>
  ),
}));
vi.mock("./NativeThemeHost.android", () => ({
  NativeThemeHost: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("./IconButton", async () => await vi.importActual("./IconButton.android"));
vi.mock("./useControlTheme", () => ({
  useControlTheme: () => ({
    colors: {
      "--color-header-foreground": "#111111",
      "--color-primary-text": "#2563eb",
      "--color-foreground-muted": "#666666",
      "--color-primary": "#2563eb",
      "--color-danger": "#dc2626",
      "--color-secondary": "#e5e7eb",
      "--color-subtle-strong": "#d1d5db",
    },
  }),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ iconSize: 20, buttonSize: 48 }),
}));
vi.mock("../../features/settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({}),
}));
vi.mock("./AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("./WorkspaceAppBar.android", () => ({
  useHasWorkspaceAppBar: () => false,
  WorkspaceAppBar: () => null,
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: (props: {
    readonly title?: string;
    readonly actions?: ReadonlyArray<{ readonly title: string }>;
    readonly children?: ReactNode | ((open: () => void) => ReactNode);
  }) => (
    <div
      data-menu-title={props.title ?? ""}
      data-menu-actions={JSON.stringify((props.actions ?? []).map((action) => action.title))}
    >
      {typeof props.children === "function" ? props.children(() => {}) : props.children}
    </div>
  ),
}));
vi.mock("./SearchField", () => ({ SearchField: () => null }));
vi.mock("./AppSymbol", () => ({
  SymbolView: (props: {
    readonly name: string | { readonly android: string };
    readonly tintColor?: string;
    readonly tintColorClassName?: string;
  }) => (
    <span
      data-symbol={typeof props.name === "string" ? props.name : props.name.android}
      data-tint-color={props.tintColor ?? ""}
      data-tint-class={props.tintColorClassName ?? ""}
    />
  ),
}));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar.android";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { BottomSheetContext } from "./BottomSheetContext";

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
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("renders a sheet bar without search outside a navigation container", () => {
  const container = render(<AppBar sheet title="Arrange threads" />);

  expect(container.textContent).toBe("Arrange threads");
});

it("keeps the refresh button while searching in a bottom sheet", () => {
  useIsFocusedMock.mockReturnValueOnce(true);
  const container = render(
    <BottomSheetContext value>
      <AppBar
        sheet
        title="Branches"
        search={{ mode: "inline", placeholder: "Search", value: "", onChangeText: () => {} }}
        refresh={{ accessibilityLabel: "Refresh branches", disabled: true, onPress: () => {} }}
      />
    </BottomSheetContext>,
  );

  const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh branches"]');
  expect(refresh?.disabled).toBe(true);
});

it("keeps pinned Side chats action and menu inline before workspace tools on narrow phones and forwards accessibilityLabel and tintColor", () => {
  const filesAction: AppBarAction = {
    accessibilityLabel: "Open files",
    icon: "folder",
    onPress: () => {},
  };
  const openInDevinAction: AppBarAction = {
    accessibilityLabel: "Open in Devin",
    icon: "desktopcomputer",
    overflowOnly: true,
    onPress: () => {},
  };
  const gitMenu: AppBarMenu = {
    title: "Git",
    icon: "arrow.branch",
    items: [{ id: "commit", title: "Commit", onPress: () => {} }],
  };
  const pinnedAction: AppBarAction = {
    id: "side-chats",
    title: "Side chats",
    accessibilityLabel: "1 side chat, needs approval",
    icon: "bubble.left.and.bubble.right",
    tintColor: "#f59e0b",
    pinOutsideDuoMore: true,
    onPress: () => {},
  };
  const pinnedMenu: AppBarMenu = {
    title: "Side chats",
    accessibilityLabel: "2 side chats, needs approval",
    icon: "bubble.left.and.bubble.right",
    tintColor: "#f59e0b",
    pinOutsideDuoMore: true,
    items: [
      { id: "sc-1", title: "Fix build", onPress: () => {} },
      { id: "sc-2", title: "Check layout", onPress: () => {} },
    ],
  };

  // 1-tap action state on narrow phone (default width 0 < 600)
  const actionContainer = render(
    <AppBar
      title="Parent thread"
      actions={[filesAction, openInDevinAction, pinnedAction]}
      menus={[gitMenu]}
    />,
  );
  const actionArea = actionContainer.querySelector('[data-testid="android-header-actions"]');
  const actionButtons = Array.from(actionArea?.querySelectorAll("button") ?? []);
  expect(actionButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "1 side chat, needs approval",
    "Open files",
    "More actions",
    "Git",
  ]);
  const overflowAfterAction = actionArea?.querySelector('[data-menu-title=""]');
  expect(JSON.parse(overflowAfterAction?.getAttribute("data-menu-actions") ?? "[]")).toEqual([
    "Open in Devin",
  ]);
  const actionSymbols = Array.from(actionArea?.querySelectorAll("[data-symbol]") ?? []);
  expect(actionSymbols[0]?.getAttribute("data-tint-color")).toBe("#f59e0b");
  expect(actionSymbols[0]?.getAttribute("data-tint-class")).toBe("");
  expect(actionSymbols[1]?.getAttribute("data-tint-color")).toBe("");
  expect(actionSymbols[1]?.getAttribute("data-tint-class")).toBe("accent-header-foreground");

  // 2+ menu state on narrow phone: same pre-tool-group slot, custom accessibilityLabel & tintColor
  const menuContainer = render(
    <AppBar
      title="Parent thread"
      actions={[filesAction, openInDevinAction]}
      menus={[gitMenu, pinnedMenu]}
    />,
  );
  const menuArea = menuContainer.querySelector('[data-testid="android-header-actions"]');
  const menuButtons = Array.from(menuArea?.querySelectorAll("button") ?? []);
  expect(menuButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "2 side chats, needs approval",
    "Open files",
    "More actions",
    "Git",
  ]);
  const overflowAfterMenu = menuArea?.querySelector('[data-menu-title=""]');
  expect(JSON.parse(overflowAfterMenu?.getAttribute("data-menu-actions") ?? "[]")).toEqual([
    "Open in Devin",
  ]);
  const menuSymbols = Array.from(menuArea?.querySelectorAll("[data-symbol]") ?? []);
  expect(menuSymbols[0]?.getAttribute("data-tint-color")).toBe("#f59e0b");
  expect(menuSymbols[0]?.getAttribute("data-tint-class")).toBe("");
});
