import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render, stubGlobal } from "../../test/render";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { usePanelAnimationSettings, usePanelNavigationSuppression } from "../panelAnimations";
import { SidebarFooter, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; the shortcut lives in the shell around it.
vi.mock(import("./Sidebar"), () => ({ default: (() => null) as never }));

import { AppSidebarLayout } from "./AppSidebarLayout";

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

function PanelAnimationReader() {
  return (
    <output data-panel-animation-reader="">{String(usePanelAnimationSettings().active)}</output>
  );
}

function SuppressionProbe(props: { readonly navigationKey: string; readonly animated: boolean }) {
  return (
    <output>{String(usePanelNavigationSuppression(props.navigationKey, props.animated))}</output>
  );
}

function ShellRoute() {
  return (
    <AppSidebarLayout>
      <PanelAnimationReader />
      <Outlet />
    </AppSidebarLayout>
  );
}

/** Every value `read` took on after this call, in order; frames may pass between assertions. */
function recordChanges(target: Element, read: () => string | null) {
  const seen: Array<string | null> = [];
  let last = read();
  const observer = new MutationObserver(() => {
    const next = read();
    if (next !== last) seen.push(next);
    last = next;
  });
  observer.observe(target, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  return { seen, [Symbol.dispose]: () => observer.disconnect() };
}

describe("panel animations across a navigation", () => {
  it("stay on until the next route renders, then hold off until it has painted", async () => {
    await page.viewport(1280, 800);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, panelAnimationDurationMs: 200 });
    const loaded = Promise.withResolvers<null>();
    const root = createRootRoute({ component: ShellRoute });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/", component: () => <p>First</p> }),
        createRoute({
          getParentRoute: () => root,
          path: "/next",
          loader: () => loaded.promise,
          component: () => <p>Next</p>,
        }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      router: false, // the routes under test are this router's
    });
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    const reader = screen.container.querySelector("[data-panel-animation-reader]")!;
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-panel-animations")).toBe("true");
      expect(reader.textContent).toBe("true");
    });
    using attribute = recordChanges(wrapper, () => wrapper.getAttribute("data-panel-animations"));
    using context = recordChanges(reader, () => reader.textContent);

    let navigation = Promise.resolve();
    await act(() => {
      navigation = router.navigate({ href: "/next" });
    });
    expect(router.state.location.pathname).toBe("/next");
    await expect.element(screen.getByText("First")).toBeInTheDocument();
    expect([attribute.seen, context.seen]).toEqual([[], []]);

    await act(async () => {
      loaded.resolve(null);
      await navigation;
    });
    await expect.element(screen.getByText("Next")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect([attribute.seen, context.seen]).toEqual([
        ["false", "true"],
        ["false", "true"],
      ]),
    );
  });

  it("are never held off while they are switched off", async () => {
    await using screen = await render(<SuppressionProbe navigationKey="/a" animated={false} />);
    const output = screen.container.querySelector("output")!;
    expect(output.textContent).toBe("false");
    using suppressed = recordChanges(output, () => output.textContent);
    await screen.rerender(<SuppressionProbe navigationKey="/b" animated={false} />);
    expect(suppressed.seen).toEqual([]);
  });
});
