import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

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

it("presents a webview at the sheet's resting place when reduced motion skips the slide", async () => {
  const emulateMotion = async (value: string) => {
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => emulateMotion(""));
  await emulateMotion("reduce");
  const panel = (open: boolean) => (
    <RightPanelSheet open={open} animationDurationMs={200} onClose={() => {}}>
      {open ? <BrowserSurfaceSlot tabId="reduced-tab" visible className="h-40 w-40" /> : null}
    </RightPanelSheet>
  );
  await using screen = await render(panel(false));
  await screen.rerender(panel(true));

  const popup = page.getByRole("dialog", { name: "Workspace panel" });
  await expect.element(popup).toHaveAttribute("data-open");
  await expect.element(popup).not.toHaveAttribute("data-starting-style");
  const slot = popup.element().querySelector('[data-browser-surface-slot="reduced-tab"]');
  expect(useBrowserSurfaceStore.getState().byTabId["reduced-tab"]?.rect?.x).toBe(
    Math.round(slot!.getBoundingClientRect().x),
  );
});
