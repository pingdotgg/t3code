import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { Sidebar, SidebarProvider, SidebarRail, SidebarTrigger } from "./sidebar";

function Harness(props: {
  readonly onResize?: (width: number) => void;
  readonly side?: "left" | "right";
}) {
  return (
    <SidebarProvider defaultOpen>
      <Sidebar
        {...(props.side ? { side: props.side } : {})}
        collapsible="offcanvas"
        resizable={{
          collapseOnResize: true,
          minWidth: 200,
          maxWidth: 600,
          ...(props.onResize ? { onResize: props.onResize } : {}),
        }}
      >
        <SidebarRail />
      </Sidebar>
      <SidebarTrigger />
    </SidebarProvider>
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
it("supports drag-to-collapse and drag-to-restore when docked on the right side", async () => {
  await page.viewport(1280, 800);
  const onResize = vi.fn();
  await using screen = await render(<Harness onResize={onResize} side="right" />, {
    router: false /* no routes involved */,
  });
  const sidebar = screen.container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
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
  const { left } = rail.getBoundingClientRect();

  // Dragging past the collapse threshold toward the right edge collapses the right-side sidebar.
  dispatch(rail, "pointerdown", left);
  dispatch(rail, "pointermove", 1270);
  dispatch(rail, "pointerup", 1270);
  await vi.waitFor(() => expect(sidebar.dataset.state).toBe("collapsed"));

  const restoreHandle = screen.container.querySelector<HTMLElement>(
    '[data-slot="sidebar-restore-handle"]',
  );
  expect(restoreHandle).not.toBeNull();

  // Dragging inward from the right edge restores the sidebar.
  dispatch(restoreHandle!, "pointerdown", 1272);
  dispatch(restoreHandle!, "pointermove", 1000);
  dispatch(restoreHandle!, "pointerup", 1000);
  await vi.waitFor(() => expect(sidebar.dataset.state).toBe("expanded"));
});
