import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarRowLayoutSection } from "./SidebarRowLayoutRow";

describe("SidebarRowLayoutSection", () => {
  // Settings is a dialog: a release that lands outside it, such as on a portaled drag ghost, leaves
  // its outside-press handler armed, and the next click inside closes Settings.
  it("releases a dragged layout item inside the editor", async () => {
    // Wide enough for the card and the samples side by side, as Settings opens on a desktop.
    await page.viewport(1280, 900);
    await using screen = await render(<SidebarRowLayoutSection />);
    const section = screen.getByRole("region", { name: "Sidebar thread rows" });
    await expect.element(section).toBeVisible();

    const releases: EventTarget[] = [];
    const record = (event: MouseEvent) => {
      if (event.target) releases.push(event.target);
    };
    document.addEventListener("mouseup", record, true);
    try {
      await userEvent.dragAndDrop(
        section.getByRole("button", { name: "Move Spacer" }).first(),
        section.getByRole("button", { name: "Move Project name" }),
        { steps: 10 },
      );
    } finally {
      document.removeEventListener("mouseup", record, true);
    }

    const topLine = [
      ...section.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
    ];
    expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
      "projectIcon",
      "spacer-0",
      "projectName",
      "time",
    ]);
    expect(releases).toHaveLength(1);
    expect(section.element().contains(releases[0] as Node)).toBe(true);
  });
});
