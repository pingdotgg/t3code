import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { BrowserSurfaceSlot } from "./BrowserSurfaceSlot";
import { leaveBrowserSurface } from "./browserSurfaceFocus";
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

it("Tab and Shift+Tab cross between the app and the page at the slot", async () => {
  const tabId = "focus-tab";
  const guard = (edge: 1 | -1) => (
    <span
      tabIndex={0}
      data-browser-surface-guard=""
      onFocus={(event) => leaveBrowserSurface(event, tabId, edge)}
    />
  );
  await using _screen = await render(
    <>
      <button type="button">Reload</button>
      <BrowserSurfaceSlot tabId={tabId} visible className="h-40 w-40" />
      <button type="button">After</button>
      <div data-electron-browser-host="">
        <div id={browserSurfaceElementId(tabId)} data-preview-viewport={tabId}>
          {guard(-1)}
          <button type="button">In page</button>
          {guard(1)}
        </div>
      </div>
    </>,
  );
  const focused = () => document.activeElement?.textContent;
  (page.getByRole("button", { name: "Reload" }).element() as HTMLElement).focus();

  await userEvent.keyboard("{Tab}");
  expect(focused()).toBe("In page");
  await userEvent.keyboard("{Tab}");
  expect(focused()).toBe("After");
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(focused()).toBe("In page");
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(focused()).toBe("Reload");
});
