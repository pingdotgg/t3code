import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { handleBrowserPageGuardFocus } from "./browserPageFocus";
import { BrowserSurfaceSlot } from "./BrowserSurfaceSlot";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";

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

  const find = page.getByRole("button", { name: "Find in page" });
  await expect.element(find).toBeVisible();
  const layer = find.element().closest<HTMLElement>("[data-browser-surface-overlay]");
  expect(Number(layer && getComputedStyle(layer).zIndex)).toBeGreaterThan(webviewZIndex);

  await find.click();
  expect(onFind).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
});

it("keeps overlays in place for an inline slot", async () => {
  await using _screen = await render(
    <div data-testid="panel">
      <BrowserSurfaceSlot tabId="inline-tab" visible className="h-40 w-40">
        <button type="button">Find in page</button>
      </BrowserSurfaceSlot>
    </div>,
  );
  const find = page.getByRole("button", { name: "Find in page" });
  await expect.element(find).toBeVisible();
  expect(find.element().closest('[data-testid="panel"]')).not.toBeNull();
  expect(useBrowserSurfaceStore.getState().byTabId["inline-tab"]?.zIndex).toBe(30);
});

it("puts the page in the sheet's tab order at its slot, and leaves it from there", async () => {
  await using _screen = await render(
    <>
      <RightPanelSheet open animationDurationMs={0} onClose={() => {}}>
        <button type="button">Preview menu</button>
        <BrowserSurfaceSlot tabId="focus-tab" visible className="h-40 w-40" />
        <button type="button">After page</button>
      </RightPanelSheet>
      {/* The hosted webview lives in a layer after the app, outside the sheet. */}
      <webview tabIndex={-1} data-preview-tab="focus-tab" />
    </>,
  );
  const webview = document.querySelector("webview")!;

  page.getByRole("button", { name: "Preview menu" }).element().focus();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(webview);

  handleBrowserPageGuardFocus("focus-tab", "next", null);
  expect(document.activeElement?.textContent).toBe("After page");
  handleBrowserPageGuardFocus("focus-tab", "previous", null);
  expect(document.activeElement?.textContent).toBe("Preview menu");
});
