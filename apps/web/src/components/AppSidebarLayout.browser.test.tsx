import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import {
  SidebarFooter,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "./ui/sidebar";
import { __setClientSettingsForTests } from "../hooks/useSettings";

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

describe("right sidebar position", () => {
  it("places the sidebar, toggle control, and drag collapse/restore on the right edge", async () => {
    await page.viewport(1280, 800);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarPosition: "right" });
    localStorage.removeItem("chat_thread_sidebar_open");
    localStorage.removeItem("chat_thread_sidebar_width");
    using _restore = {
      [Symbol.dispose]: () => {
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
        localStorage.removeItem("chat_thread_sidebar_open");
        localStorage.removeItem("chat_thread_sidebar_width");
      },
    };

    await using screen = await render(
      <AppSidebarLayout>
        <SidebarInset>
          <div data-testid="main-content">Workspace</div>
        </SidebarInset>
      </AppSidebarLayout>,
    );

    const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
    const sidebar = screen.container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
    const container = sidebar.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
    const inset = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-inset"]')!;
    const control = screen.container.querySelector<HTMLElement>("[data-sidebar-control]")!;

    expect(wrapper.getAttribute("data-sidebar-side")).toBe("right");
    expect(sidebar.getAttribute("data-side")).toBe("right");

    const containerRect = container.getBoundingClientRect();
    const insetRect = inset.getBoundingClientRect();
    const controlRect = control.getBoundingClientRect();
    expect(insetRect.left).toBe(0);
    expect(containerRect.right).toBeCloseTo(1280, 1);
    expect(insetRect.right).toBeCloseTo(containerRect.left, 1);
    expect(controlRect.right).toBeGreaterThan(containerRect.left);

    const rail = sidebar.querySelector<HTMLElement>('[data-sidebar="rail"]')!;
    const pointer = {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      button: 0,
      pointerType: "mouse",
    };
    const dispatch = (target: HTMLElement, type: string, clientX: number) =>
      target.dispatchEvent(new PointerEvent(type, { ...pointer, clientX }));

    const startX = containerRect.left;
    dispatch(rail, "pointerdown", startX);
    dispatch(rail, "pointermove", startX - 60);
    await vi.waitFor(() =>
      expect(container.getBoundingClientRect().width).toBeCloseTo(containerRect.width + 60, 0),
    );
    dispatch(rail, "pointerup", startX - 60);

    const widenedStartX = container.getBoundingClientRect().left;
    dispatch(rail, "pointerdown", widenedStartX);
    dispatch(rail, "pointermove", 1280);
    await vi.waitFor(() =>
      expect(container.getBoundingClientRect().left).toBeGreaterThanOrEqual(1280),
    );
    dispatch(rail, "pointerup", 1280);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));

    const edge = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-restore-edge"]')!;
    const handle = screen.container.querySelector<HTMLElement>(
      '[data-slot="sidebar-restore-handle"]',
    )!;
    const edgeBounds = edge.getBoundingClientRect();
    expect(edgeBounds.right).toBeCloseTo(1272, 1);
    await userEvent.hover(edge);
    dispatch(handle, "pointerdown", edgeBounds.left + 1);
    dispatch(handle, "pointermove", edgeBounds.left - 240);
    await vi.waitFor(() => expect(container.getBoundingClientRect().right).toBeCloseTo(1280, 1));
    dispatch(handle, "pointerup", edgeBounds.left - 240);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
  });
});
