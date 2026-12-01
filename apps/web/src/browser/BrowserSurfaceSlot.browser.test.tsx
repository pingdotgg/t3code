import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { BrowserSurfaceSlot } from "./BrowserSurfaceSlot";
import { focusBrowserSurfaceNeighbor, takeBrowserSurfaceExitTarget } from "./browserSurfaceFocus";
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
  expect(document.querySelector("[data-browser-surface-slot]")?.hasAttribute("aria-owns")).toBe(
    false,
  );
});

function HostedPage(props: { readonly tabId: string; readonly onFocus?: () => void }) {
  return (
    <div data-electron-browser-host>
      <div id={browserSurfaceElementId(props.tabId)}>
        <webview tabIndex={-1} onFocus={props.onFocus} />
        <button type="button">Page toolbar</button>
      </div>
    </div>
  );
}

it("puts the page in the Tab order where the slot is, not where its layer is", async () => {
  await using _screen = await render(
    <>
      <button type="button">Preview menu</button>
      <BrowserSurfaceSlot tabId="tab-order" visible className="h-40 w-40" />
      <button type="button">Composer</button>
      <HostedPage tabId="tab-order" />
    </>,
  );
  page.getByRole("button", { name: "Preview menu" }).element().focus();

  await userEvent.tab();
  expect(document.activeElement?.tagName).toBe("WEBVIEW");

  focusBrowserSurfaceNeighbor("tab-order", "forward");
  expect(document.activeElement).toBe(page.getByRole("button", { name: "Composer" }).element());
  expect(takeBrowserSurfaceExitTarget()).toBe(document.activeElement);
  expect(takeBrowserSurfaceExitTarget()).toBeNull();
  focusBrowserSurfaceNeighbor("tab-order", "backward");
  expect(document.activeElement).toBe(page.getByRole("button", { name: "Preview menu" }).element());
});

it("keeps the page's Tab neighbors inside the right panel sheet", async () => {
  const onPageFocus = vi.fn();
  await using _screen = await render(
    <>
      <button type="button">Composer</button>
      <RightPanelSheet open animationDurationMs={0} onClose={vi.fn()}>
        <button type="button">Preview menu</button>
        <BrowserSurfaceSlot tabId="sheet-order" visible className="h-40 w-40" />
      </RightPanelSheet>
      <HostedPage tabId="sheet-order" onFocus={onPageFocus} />
    </>,
  );
  const menu = page.getByRole("button", { name: "Preview menu" });
  await expect.element(menu).toBeVisible();
  menu.element().focus();

  // A real guest takes focus out of the document; this stand-in loses it to the sheet's trap.
  await userEvent.tab();
  expect(onPageFocus).toHaveBeenCalledOnce();

  focusBrowserSurfaceNeighbor("sheet-order", "backward");
  expect(document.activeElement).toBe(menu.element());
  focusBrowserSurfaceNeighbor("sheet-order", "forward");
  expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
});
