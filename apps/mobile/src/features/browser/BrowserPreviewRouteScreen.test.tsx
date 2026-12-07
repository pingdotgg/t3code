import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type TestTab = {
  readonly tabId: string;
  readonly updatedAt: number;
  readonly canGoBack: boolean;
  readonly navStatus:
    | { readonly _tag: "Idle" }
    | { readonly _tag: "Success"; readonly url: string; readonly title: string };
};

const { Children, state } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  state: { tabs: [] as TestTab[] },
}));

vi.mock("react-native", () => ({ Platform: { OS: "android" }, View: Children }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: Children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ goBack: vi.fn() }),
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    actions: ReadonlyArray<{ id: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <>
      {props.actions.map((action) => (
        <button
          key={action.id}
          data-select-tab={action.id}
          onClick={() => props.onPressAction({ nativeEvent: { event: action.id } })}
        />
      ))}
    </>
  ),
}));
vi.mock("../../components/ui/Notice", () => ({
  Notice: (props: { message: string; onDismiss?: () => void }) => (
    <div data-notice="">
      {props.message}
      <button data-dismiss="" onClick={props.onDismiss} />
    </div>
  ),
}));
vi.mock("../../lib/appState", () => ({ useAppForeground: () => true }));
vi.mock("../../state/preview", () => ({
  useThreadServerBrowserTabs: () => ({ tabs: state.tabs, loaded: true }),
}));
vi.mock("../../state/session", () => ({ usePreparedConnection: () => ({ _tag: "None" }) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    bar: { trailing: ReactNode };
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => (
    <>
      {props.bar.trailing}
      {props.children({ topInset: 0, onScrollDirection: () => {} })}
    </>
  ),
}));
vi.mock("./BrowserTabMenu", () => ({ BrowserTabMenu: () => null }));
vi.mock("./PreviewStreamWebView", () => ({ PreviewStreamWebView: () => null }));

import { BrowserPreviewRouteScreen } from "./BrowserPreviewRouteScreen";

const REVIEW_NOTICE = "Review notes for this page are added from RuCode on desktop or the web";

const tab = (tabId: string, url: string | null, updatedAt = 1): TestTab => ({
  tabId,
  updatedAt,
  canGoBack: false,
  navStatus: url === null ? { _tag: "Idle" } : { _tag: "Success", url, title: "" },
});

function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (tabs: TestTab[], tabId: string) => {
    state.tabs = tabs;
    act(() =>
      root.render(
        <BrowserPreviewRouteScreen
          route={{ params: { environmentId: "env-1", threadId: "thread-1", tabId } }}
        />,
      ),
    );
  };
  const click = (selector: string) =>
    act(() => container.querySelector<HTMLElement>(selector)?.click());
  return {
    render,
    click,
    notices: () => container.querySelectorAll("[data-notice]").length,
    text: () => container.textContent ?? "",
    unmount: () => act(() => root.unmount()),
  };
}

it("says where to review an iter8 page, and nothing on any other page", () => {
  const screen = mount();
  try {
    screen.render([tab("a", "http://my-page.localhost:3990/docs")], "a");
    expect(screen.text()).toContain(REVIEW_NOTICE);

    screen.render([tab("a", "https://example.com/docs")], "a");
    expect(screen.notices()).toBe(0);
    screen.render([tab("a", "http://localhost:3990/docs")], "a");
    expect(screen.notices()).toBe(0);
    screen.render([tab("a", null)], "a");
    expect(screen.notices()).toBe(0);
  } finally {
    screen.unmount();
  }
});

it("hides a dismissed notice for that tab only, including after switching away and back", () => {
  const screen = mount();
  try {
    const tabs = [
      tab("a", "http://first.localhost:3990/"),
      tab("b", "http://second.localhost:3991/"),
    ];
    screen.render(tabs, "a");
    expect(screen.notices()).toBe(1);

    screen.click("[data-dismiss]");
    expect(screen.notices()).toBe(0);

    screen.click("[data-select-tab=b]");
    expect(screen.notices()).toBe(1);

    screen.click("[data-select-tab=a]");
    expect(screen.notices()).toBe(0);
  } finally {
    screen.unmount();
  }
});
