import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { BrowserSurfaceSlot } from "./BrowserSurfaceSlot";
import { browserSurfaceElementId, useBrowserSurfaceStore } from "./browserSurfaceStore";

it("presents a webview in the right panel sheet above the sheet, and its overlays above the webview", async () => {
  const onFind = vi.fn();
  const onClose = vi.fn();
  await using _screen = await render(
    <RightPanelSheet open animationDurationMs={0} onClose={onClose}>
      <BrowserSurfaceSlot tabId="sheet-tab" visible className="h-40 w-40">
        <button type="button" className="pointer-events-auto" onClick={onFind}>
          Find in page
        </button>
      </BrowserSurfaceSlot>
    </RightPanelSheet>,
  );
  const sheet = document.querySelector('[data-slot="sheet-viewport"]');
  const sheetZIndex = Number(getComputedStyle(sheet!).zIndex);
  const webviewZIndex = useBrowserSurfaceStore.getState().byTabId["sheet-tab"]?.zIndex ?? 0;

  expect(sheetZIndex).toBe(46);
  expect(webviewZIndex).toBeGreaterThan(sheetZIndex);
  // The sheet aria-hides the webview's fixed layer, so the slot must own it for screen readers.
  expect(sheet!.querySelector("[data-browser-surface-slot]")?.getAttribute("aria-owns")).toBe(
    browserSurfaceElementId("sheet-tab"),
  );

  const find = page.getByRole("button", { name: "Find in page" });
  await expect.element(find).toBeVisible();
  const layer = find.element().closest<HTMLElement>("[data-browser-surface-overlay]");
  expect(Number(layer && getComputedStyle(layer).zIndex)).toBeGreaterThan(webviewZIndex);

  await find.click();
  expect(onFind).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
});

it("re-presents the webview where the slot settles once the sheet slides in", async () => {
  const sheet = (open: boolean) => (
    <RightPanelSheet open={open} animationDurationMs={150} onClose={vi.fn()}>
      <BrowserSurfaceSlot tabId="sliding-tab" visible className="h-40 w-40" />
    </RightPanelSheet>
  );
  await using screen = await render(sheet(false));
  await screen.rerender(sheet(true));
  const slot = document.querySelector('[data-browser-surface-slot="sliding-tab"]')!;
  const popup = slot.closest('[data-slot="sheet-popup"]')!;

  // The slide is a transform, so nothing resizes and only the transition's end can re-measure.
  await vi.waitFor(() => {
    expect(popup.getAnimations()).toHaveLength(0);
    expect(useBrowserSurfaceStore.getState().byTabId["sliding-tab"]?.rect?.x).toBe(
      Math.round(slot.getBoundingClientRect().x),
    );
  });
});
