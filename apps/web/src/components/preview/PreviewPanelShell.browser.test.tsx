import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { act, render, type Screen, stubGlobal } from "../../../test/render";
import { PreviewPanelShell } from "./PreviewPanelShell";

function Workspace(props: { open: boolean; present?: boolean; children?: ReactNode }) {
  return (
    <div>
      <div data-workspace-area="composer">
        <input aria-label="Message New thread" />
      </div>
      <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
      {(props.present ?? true) ? (
        <PreviewPanelShell mode="inline" open={props.open}>
          {props.children ?? <div role="region" aria-label="Open a surface" tabIndex={-1} />}
        </PreviewPanelShell>
      ) : null}
    </div>
  );
}

// Mirrors rightPanel.toggle from the composer: the panel opens and the shortcut focuses its content.
async function openPanelFromComposer(screen: Screen) {
  await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
  await screen.rerender(<Workspace open />);
  await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
}

describe("PreviewPanelShell focus", () => {
  it("returns focus to the composer when a panel opened from it collapses", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("returns focus to the composer when a panel opened from it unmounts", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} present={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });
});

describe("PreviewPanelShell resize", () => {
  it("resizes the clipped content without changing the width property on its descendants", async () => {
    const storageKey = "test:preview-panel-live-width";
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    const panel = (open: boolean) => (
      <div style={{ width: 1000 }}>
        <PreviewPanelShell
          mode="inline"
          defaultWidth={400}
          widthStorageKey={storageKey}
          open={open}
        >
          <div role="region" aria-label="Panel content" />
        </PreviewPanelShell>
      </div>
    );
    try {
      using _width = stubGlobal("innerWidth", 1000);
      await using screen = await render(panel(true));
      const handle = screen.getByRole("separator").element();
      const host = handle.parentElement!;
      const content = screen.getByRole("region", { name: "Panel content" }).element();
      const inheritedWidth = () => getComputedStyle(content).getPropertyValue("--resizable-width");
      const before = inheritedWidth();
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      // Synthetic events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 460 }));
      });

      await vi.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(440);
        expect(content.getBoundingClientRect().width).toBe(439);
      });
      expect(inheritedWidth()).toBe(before);

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 460 }));
      });
      await screen.rerender(panel(false));
      expect(content.getBoundingClientRect().width).toBe(439);
    } finally {
      styles.remove();
      localStorage.removeItem(storageKey);
    }
  });

  it("clamps panel width to the row container without a synchronous clientWidth read on mount", async () => {
    const storageKey = "test:preview-panel-clamp-width";
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    const clientWidthSpy = vi.spyOn(Element.prototype, "clientWidth", "get");
    const panel = (rowWidth: number) => (
      <div style={{ width: rowWidth }}>
        <PreviewPanelShell mode="inline" defaultWidth={600} widthStorageKey={storageKey} open>
          <div role="region" aria-label="Clamped panel" />
        </PreviewPanelShell>
      </div>
    );
    try {
      using _width = stubGlobal("innerWidth", 1280);
      await using screen = await render(panel(800));
      const host = screen.getByRole("separator").element().parentElement!;

      // 800 - 360 (sibling column min width) = 440px cap delivered by ResizeObserver.
      await vi.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(440);
      });
      expect(clientWidthSpy).not.toHaveBeenCalled();

      // Resizing the row updates the cap dynamically.
      await screen.rerender(panel(760));
      await vi.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(400);
      });
    } finally {
      clientWidthSpy.mockRestore();
      styles.remove();
      localStorage.removeItem(storageKey);
    }
  });
});
