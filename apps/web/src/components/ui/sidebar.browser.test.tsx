import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import { Sidebar, SidebarInset, SidebarProvider, SidebarTrigger } from "./sidebar";

function moveMouse(x: number, y: number) {
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerType: "mouse",
    }),
  );
}

it("restores collapsed and expanded desktop state after remounting", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_persistence_test";
  localStorage.removeItem(storageKey);
  const layout = () => (
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
    </SidebarProvider>
  );
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(trigger);
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  }
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
  }
  await using screen = await render(layout(), { router: false /* no routes involved */ });
  await expect
    .element(screen.getByRole("button", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-pressed", "true");
  localStorage.removeItem(storageKey);
});

it("peeks the collapsed sidebar on left-edge hover without shifting layout and pins or dismisses cleanly", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen={false} data-panel-animations="false">
      <Sidebar collapsible="offcanvas" hoverPeek>
        <input aria-label="Search threads" type="text" />
        <button type="button">Thread A</button>
      </Sidebar>
      <SidebarInset>
        <button type="button">Outside action</button>
      </SidebarInset>
      <div
        data-sidebar-control=""
        className="pointer-events-none fixed top-0 left-3 z-50 flex h-[52px] items-center"
      >
        <SidebarTrigger className="pointer-events-auto" />
      </div>
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  using _timers = fakeTimers();

  const sidebar = screen.container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
  const container = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
  const gap = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-gap"]')!;
  const triggerButton = screen.container.querySelector<HTMLButtonElement>(
    '[data-sidebar="trigger"]',
  )!;
  const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
  const search = screen.getByRole("textbox", { name: "Search threads" });
  const outside = screen.getByRole("button", { name: "Outside action" });

  moveMouse(4, 20);
  await act(() => vi.advanceTimersByTime(200));
  expect(sidebar.getAttribute("data-peek")).toBeNull();
  expect(sidebar.inert).toBe(true);

  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(50));
  moveMouse(400, 300);
  await act(() => vi.advanceTimersByTime(200));
  expect(sidebar.getAttribute("data-peek")).toBeNull();

  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(100));
  await expect.element(screen.getByRole("button", { name: "Thread A" })).toBeVisible();
  expect(sidebar.getAttribute("data-peek")).toBe("true");
  expect(sidebar.inert).toBe(false);
  expect(container.getBoundingClientRect().left).toBe(0);
  expect(gap.getBoundingClientRect().width).toBe(0);

  await userEvent.click(search);
  moveMouse(600, 300);
  await act(() => vi.advanceTimersByTime(500));
  await expect.element(search).toHaveFocus();
  expect(sidebar.getAttribute("data-peek")).toBe("true");

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBeNull());
  expect(sidebar.inert).toBe(true);
  await expect.element(trigger).toHaveFocus();

  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(100));
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBe("true"));
  moveMouse(500, 300);
  await act(() => vi.advanceTimersByTime(220));
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBeNull());

  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(100));
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBe("true"));
  await userEvent.click(outside);
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBeNull());

  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(100));
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBe("true"));
  await userEvent.click(trigger);
  await vi.waitFor(() => expect(sidebar.getAttribute("data-state")).toBe("expanded"));
  expect(sidebar.getAttribute("data-peek")).toBeNull();
  expect(gap.getBoundingClientRect().width).toBeGreaterThan(0);

  // DOM click keeps the pointer parked in the left edge, matching shortcut or drag collapse.
  moveMouse(4, 300);
  triggerButton.click();
  await vi.waitFor(() => expect(sidebar.getAttribute("data-state")).toBe("collapsed"));
  moveMouse(6, 300);
  await act(() => vi.advanceTimersByTime(200));
  expect(sidebar.getAttribute("data-peek")).toBeNull();

  moveMouse(400, 300);
  moveMouse(4, 300);
  await act(() => vi.advanceTimersByTime(100));
  await vi.waitFor(() => expect(sidebar.getAttribute("data-peek")).toBe("true"));
});
