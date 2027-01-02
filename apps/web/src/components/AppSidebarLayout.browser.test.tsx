import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render, stubGlobal } from "../../test/render";
import { SidebarFooter, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  updateClientSettings,
} from "../hooks/useSettings";
import { AppSidebarLayout } from "./AppSidebarLayout";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../env", () => ({ isElectron: true }));
vi.mock("./Sidebar", () => ({ default: () => null }));
vi.mock("./BackgroundThreadAnnouncer", () => ({ BackgroundThreadAnnouncer: () => null }));
vi.mock("./sidebar/SidebarChrome", () => ({ SidebarBrandWidthProbe: () => null }));
const storedSettings = vi.hoisted(() => ({ current: Promise.resolve<unknown>(null) }));

vi.mock("../localApi", () => ({
  ensureLocalApi: () => ({
    persistence: {
      getClientSettings: () => storedSettings.current,
      setClientSettings: async () => undefined,
    },
  }),
}));

function setup(historySwipeNavigation: boolean) {
  storedSettings.current = Promise.resolve(null);
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, historySwipeNavigation });
}

function wheel(deltaX: number) {
  window.dispatchEvent(new WheelEvent("wheel", { deltaX, clientY: 200 }));
}

describe("desktop history swipe navigation", () => {
  it.each(["back", "forward"] as const)(
    "disables %s swipes and can re-enable them without reloading",
    async (direction) => {
      setup(false);
      using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      using _available = vi
        .spyOn(window.navigation, direction === "back" ? "canGoBack" : "canGoForward", "get")
        .mockReturnValue(true);
      await using screen = await render(<AppSidebarLayout>Thread</AppSidebarLayout>);
      using navigate = vi
        .spyOn(window.navigation, direction)
        .mockImplementation(() => ({ committed: Promise.reject() }));
      const deltaX = direction === "back" ? -140 : 140;

      await act(() => {
        wheel(deltaX);
        wheel(0);
      });
      expect(navigate).not.toHaveBeenCalled();
      await expect.element(screen.getByTestId("history-swipe-indicator")).not.toBeInTheDocument();

      await act(() => updateClientSettings({ historySwipeNavigation: true }));
      await act(() => wheel(deltaX));
      await expect.element(screen.getByTestId("history-swipe-indicator")).toBeInTheDocument();

      await act(() => updateClientSettings({ historySwipeNavigation: false }));
      await expect.element(screen.getByTestId("history-swipe-indicator")).not.toBeInTheDocument();
      await act(() => wheel(0));
      expect(navigate).not.toHaveBeenCalled();

      await act(() => updateClientSettings({ historySwipeNavigation: true }));
      await act(() => {
        wheel(deltaX);
        wheel(0);
      });
      expect(navigate).toHaveBeenCalledOnce();
    },
  );

  it("keeps swipes off until the saved settings load", async () => {
    const saved = Promise.withResolvers<unknown>();
    storedSettings.current = saved.promise;
    __resetClientSettingsPersistenceForTests();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using _available = vi.spyOn(window.navigation, "canGoBack", "get").mockReturnValue(true);
    await using _screen = await render(<AppSidebarLayout>Thread</AppSidebarLayout>);
    using navigate = vi
      .spyOn(window.navigation, "back")
      .mockImplementation(() => ({ committed: Promise.reject() }));

    await act(() => {
      wheel(-140);
      wheel(0);
    });
    expect(navigate).not.toHaveBeenCalled();

    saved.resolve({ historySwipeNavigation: false });
    await act(() => saved.promise);
    await act(() => {
      wheel(-140);
      wheel(0);
    });
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });

  it("aligns the sidebar toggle icon with the sidebar icon column on Linux", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    document.documentElement.classList.add("wco");
    const previousFontSize = document.documentElement.style.fontSize;
    try {
      await using screen = await render(
        <AppSidebarLayout>
          <div className="fixed bottom-0 left-0 w-64">
            <SidebarFooter>
              <SidebarMenu className="flex-row items-center">
                <SidebarMenuItem>
                  <SidebarMenuButton aria-label="Settings" size="icon">
                    <svg className="size-4" data-testid="footer-icon" />
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarFooter>
          </div>
        </AppSidebarLayout>,
      );

      const triggerIcon = screen.container.querySelector<SVGElement>(
        '[data-sidebar="trigger"] svg',
      )!;
      const footerIcon = screen.container.querySelector<SVGElement>('[data-testid="footer-icon"]')!;

      for (const fontSize of [16, 18]) {
        document.documentElement.style.fontSize = `${fontSize}px`;
        await vi.waitFor(() => {
          const triggerRect = triggerIcon.getBoundingClientRect();
          const footerRect = footerIcon.getBoundingClientRect();
          expect(triggerRect.left + triggerRect.width / 2).toBeCloseTo(
            footerRect.left + footerRect.width / 2,
            1,
          );
        });
      }

      document.documentElement.style.fontSize = "16px";
      await page.viewport(375, 800);
      await vi.waitFor(() => {
        const mobileTriggerRect = triggerIcon.getBoundingClientRect();
        const mobileFooterRect = footerIcon.getBoundingClientRect();
        expect(mobileTriggerRect.left + mobileTriggerRect.width / 2).toBeCloseTo(
          mobileFooterRect.left + mobileFooterRect.width / 2,
          1,
        );
      });
    } finally {
      document.documentElement.classList.remove("wco");
      document.documentElement.style.fontSize = previousFontSize;
    }
  });
});

// regression: #19079
it("disables macOS window dragging in native fullscreen and restores it on exit", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let setFullscreen: (fullscreen: boolean) => void;
  using _bridge = stubGlobal("desktopBridge", {
    getWindowFullscreenState: () => true,
    onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
      setFullscreen = listener;
      return () => {};
    },
    onMenuAction: () => () => {},
  });
  await using screen = await render(
    <AppSidebarLayout>
      <header className="drag-region" />
    </AppSidebarLayout>,
  );
  const titlebar = screen.getByRole("banner").element();
  const region = () => getComputedStyle(titlebar).getPropertyValue("-webkit-app-region");
  expect(region()).not.toBe("drag");
  await act(() => setFullscreen(false));
  expect(region()).toBe("drag");
});

it("leaves Pull requests on plain Escape, not on Shift+Escape or a dialog's Escape", async () => {
  await page.viewport(1280, 800);
  const layout = (dialog: boolean) => (
    <AppSidebarLayout>
      <button type="button">Outside</button>
      {dialog && (
        <div role="dialog" aria-modal="true">
          <button type="button">Inside</button>
        </div>
      )}
    </AppSidebarLayout>
  );
  await using screen = await render(layout(true), { router: "/pull-requests" });
  const router = screen.router!;
  using navigate = vi.spyOn(router, "navigate");

  await userEvent.click(screen.getByRole("button", { name: "Inside" }));
  await userEvent.keyboard("{Escape}");
  expect(navigate).not.toHaveBeenCalled();

  await screen.rerender(layout(false));
  await userEvent.click(screen.getByRole("button", { name: "Outside" }));
  await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
  expect(navigate).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
});
