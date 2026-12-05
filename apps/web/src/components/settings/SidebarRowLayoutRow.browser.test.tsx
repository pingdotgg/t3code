import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { updateClientSettings } from "../../hooks/useSettings";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, storedSidebarRowLayout } from "../sidebar/sidebarRowLayout";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";

// Each test drags the spacer before the project name, which the next one would otherwise start with.
const resetLayout = () =>
  updateClientSettings({ sidebarRowLayout: storedSidebarRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT) });

describe("SidebarRowLayoutRow", () => {
  it("explains the local environment switch's browser limitation", async () => {
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));

    const toggle = page.getByRole("switch", { name: "Hide this device's environment" });
    await expect
      .element(toggle)
      .toHaveAccessibleDescription(
        "In a browser, this works with localhost or a loopback IP, not a LAN address.",
      );
  });

  // A release outside the dialog leaves its outside-press handler armed, and the next click inside
  // closes the dialog.
  it("releases a dragged layout item inside the dialog", async () => {
    // At the default narrow viewport the overlay ends up away from the pointer, so the release
    // never lands on it.
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const releases: EventTarget[] = [];
    const record = (event: MouseEvent) => {
      if (event.target) releases.push(event.target);
    };
    document.addEventListener("mouseup", record, true);
    try {
      await userEvent.dragAndDrop(
        dialog.getByRole("button", { name: "Move Spacer" }).first(),
        dialog.getByRole("button", { name: "Move Project name" }),
        { steps: 10 },
      );
    } finally {
      document.removeEventListener("mouseup", record, true);
    }

    const topLine = [
      ...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
    ];
    expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
      "projectIcon",
      "spacer-0",
      "projectName",
      "time",
    ]);
    expect(releases).toHaveLength(1);
    expect(dialog.element().contains(releases[0] as Node)).toBe(true);
  });

  it("drops at the release point when the last move has not rendered yet", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const center = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    };
    const spacerChip = dialog.getByRole("button", { name: "Move Spacer" }).first();
    const spacer = spacerChip.element();
    const from = center(spacer);
    const to = center(dialog.getByRole("button", { name: "Move Project name" }).element());
    const pointer = (type: string, point: { x: number; y: number }, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: point.x,
        clientY: point.y,
      });

    spacer.dispatchEvent(pointer("pointerdown", from, 1));
    spacer.dispatchEvent(pointer("pointermove", { x: from.x - 10, y: from.y }, 1));
    await expect.element(spacerChip).toHaveAttribute("aria-pressed", "true");
    // Move and release in one task, so no render reports the move before the drop.
    const under = document.elementFromPoint(to.x, to.y)!;
    under.dispatchEvent(pointer("pointermove", to, 1));
    under.dispatchEvent(pointer("pointerup", to, 0));

    await vi.waitFor(() => {
      const topLine = [
        ...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
      ];
      expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
        "projectIcon",
        "spacer-0",
        "projectName",
        "time",
      ]);
    });
  });
});
