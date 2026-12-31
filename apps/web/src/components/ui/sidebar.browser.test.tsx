import { type CSSProperties, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import { Sidebar, SidebarProvider, SidebarRail, SidebarTrigger, useSidebar } from "./sidebar";

function SidebarLayoutProbe() {
  return <p>{useSidebar().isMobile ? "Narrow layout" : "Wide layout"}</p>;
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

it("does not reopen the narrow sidebar after the window was widened", async () => {
  await page.viewport(504, 892);
  await using screen = await render(
    <SidebarProvider>
      <SidebarTrigger />
      <SidebarLayoutProbe />
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(trigger);
  await expect.element(trigger).toHaveAttribute("aria-pressed", "true");

  await page.viewport(1440, 900);
  await expect.element(screen.getByText("Wide layout")).toBeVisible();
  await page.viewport(504, 892);
  await expect.element(screen.getByText("Narrow layout")).toBeVisible();
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
});

const railPointer = (type: string, clientX: number) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    clientX,
  });

const railMouse = (type: "click" | "dblclick", detail = 2) =>
  new MouseEvent(type, { bubbles: true, cancelable: true, detail });

async function mountResizableSidebar(initialWidth = 256) {
  await page.viewport(1280, 800);
  const onResize = vi.fn();
  const onReset = vi.fn();
  function Harness() {
    const [width, setWidth] = useState(initialWidth);
    const style = { "--sidebar-width": `${width}px`, "--panel-animation-duration": "0ms" };
    return (
      <SidebarProvider data-panel-animations="false" style={style as CSSProperties}>
        <Sidebar
          side="left"
          collapsible="offcanvas"
          resizable={{
            collapseOnResize: true,
            minWidth: 208,
            maxWidth: 520,
            onResize: (next) => {
              setWidth(next);
              onResize(next);
            },
          }}
        >
          <SidebarRail
            onDoubleClick={() => {
              setWidth(256);
              onReset();
            }}
          />
        </Sidebar>
      </SidebarProvider>
    );
  }
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(<Harness />, { router: false /* no routes involved */ }));
  stack.use(fakeTimers());
  const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
  const container = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
  const rail = screen.container.querySelector<HTMLButtonElement>('[data-slot="sidebar-rail"]')!;
  // Synthetic pointer events have no browser pointer to capture.
  Object.assign(rail, {
    setPointerCapture: () => {},
    hasPointerCapture: () => true,
    releasePointerCapture: () => {},
  });
  const drag = async (
    from: number,
    to: number,
    end: "up" | "blur" | "cancel",
    afterFrame?: () => void,
  ) => {
    await act(() => {
      rail.dispatchEvent(railPointer("pointerdown", from));
      if (to !== from) rail.dispatchEvent(railPointer("pointermove", to));
    });
    if (afterFrame) {
      await act(() => vi.advanceTimersToNextFrame());
      afterFrame();
    }
    await act(() => {
      if (end === "blur") window.dispatchEvent(new Event("blur"));
      else rail.dispatchEvent(railPointer(end === "up" ? "pointerup" : "pointercancel", to));
    });
  };
  const width = () => wrapper.style.getPropertyValue("--sidebar-width");
  const resources = stack.move();
  return {
    wrapper,
    container,
    rail,
    drag,
    width,
    onResize,
    onReset,
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

describe("SidebarRail resize", () => {
  it("commits dragged width on blur or pointercancel", async () => {
    await using h = await mountResizableSidebar();
    await h.drag(256, 380, "blur", () => expect(h.container.style.width).toBe("380px"));
    expect(h.onResize).toHaveBeenLastCalledWith(380);
    expect(h.width()).toBe("380px");
    expect(h.wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await h.drag(380, 420, "cancel");
    expect(h.onResize).toHaveBeenLastCalledWith(420);
    expect(h.width()).toBe("420px");
  });

  it("still aborts an interrupted drag past the collapse threshold without collapsing", async () => {
    await using h = await mountResizableSidebar();
    await h.drag(256, 20, "blur", () =>
      expect(h.wrapper.dataset.sidebarDragState).toBe("collapsed"),
    );
    expect(h.wrapper.getAttribute("data-sidebar-state")).toBe("expanded");
    expect(h.wrapper.dataset.sidebarDragState).toBeUndefined();
    expect(h.onResize).not.toHaveBeenCalled();

    await h.drag(256, 20, "cancel");
    expect(h.wrapper.getAttribute("data-sidebar-state")).toBe("expanded");
    expect(h.onResize).not.toHaveBeenCalled();
  });

  it("suppresses dblclick right after a drag but keeps later intentional double-click resets", async () => {
    await using h = await mountResizableSidebar(340);
    await h.drag(340, 340, "up");
    expect(h.onResize).not.toHaveBeenCalled();

    await h.drag(340, 420, "up", () => expect(h.container.style.width).toBe("420px"));
    await act(() => {
      h.rail.dispatchEvent(railMouse("click"));
      h.rail.dispatchEvent(railMouse("dblclick"));
    });
    expect(h.onReset).not.toHaveBeenCalled();
    expect(h.width()).toBe("420px");

    await h.drag(420, 700, "up");
    expect(h.width()).toBe("520px");

    await act(() => {
      for (const detail of [1, 2]) {
        h.rail.dispatchEvent(railPointer("pointerdown", 520));
        h.rail.dispatchEvent(railPointer("pointerup", 520));
        h.rail.dispatchEvent(railMouse("click", detail));
      }
      h.rail.dispatchEvent(railMouse("dblclick"));
    });
    expect(h.onReset).toHaveBeenCalledTimes(1);
    expect(h.width()).toBe("256px");
  });
});
